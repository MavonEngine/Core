import type { DevMiddleware, DevPluginContext } from '@mavonengine/core/Plugins/types'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { AmbientCgAsset, AssetKind, ImportedAsset, MaterialMap, Resolution } from './shared'
import { copyFileSync, createWriteStream, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { readBody } from '@mavonengine/core/Plugins/devRequest'
import { resolveInside } from '@mavonengine/core/Plugins/ProjectConfig'
import { defineDevPlugin } from '@mavonengine/core/Plugins/types'
import {
  API_BASE,
  API_TYPES,
  ASSET_KINDS,
  DOWNLOAD_HOSTS,
  graphName,
  ID_RE,
  importedAssets,
  importedResources,
  MATERIAL_MAPS,
  materialGraph,
  RESOLUTIONS,
  thumbnailUrl,
  USER_AGENT,
} from './shared'
import { readZipEntry, zipEntries } from './unzip'

/*
 * The plugin's dev entry, in the client's Vite dev server. The editor's panel only ever talks to this, never to
 * ambientCG: it fetches the material list, thumbnails and downloads once and keeps them in
 * `.mavonengine/plugins/<package>/`, and on import copies the maps into its files directory (`files/` there, not
 * committed), which the dev server serves at `/plugins/<package>/`. The release fetches again those the scenes use.
 */

/** How long the material list and download lists are used before asking ambientCG again */
const LIST_TTL_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000
/** Materials per page of the list. ambientCG answers up to this many at once */
const PAGE = 1000
const MAX_REDIRECTS = 5

/** A material as `full_json` describes it, the part used here */
interface RawAsset {
  assetId?: string
  displayName?: string
  displayCategory?: string
  tags?: string[]
  maps?: string[]
  downloadCount?: number
  releaseDate?: string
  downloadFolders?: Record<string, {
    downloadFiletypeCategories?: Record<string, {
      downloads?: { downloadLink?: string, attribute?: string, size?: number }[]
    }>
  }>
}
interface RawPage {
  numberOfResults?: number
  foundAssets?: RawAsset[]
}

/** A download of a material, by its attribute, e.g. `1K-JPG` */
type Downloads = Record<string, { url: string, size?: number }>

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The part of the dev context this uses, so tests can make one */
export type AmbientCgContext = Pick<DevPluginContext, 'dataDir' | 'filesDir' | 'projectRoot' | 'options' | 'logger' | 'updateOptions'>

/**
 * Put the cached file `from` at `to` without a second copy on disk: a hard link, both names for the same data. A copy
 * where a link can't be made, e.g. on another drive
 */
function linkFile(from: string, to: string) {
  rmSync(to, { force: true })
  try {
    linkSync(from, to)
  }
  catch {
    copyFileSync(from, to)
  }
}

function writeAtomic(file: string, data: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, data)
  renameSync(temp, file)
}

/** An HDRI's map in its download, e.g. `EveningSkyHDRI049B_1K_HDR.exr`. The tonemapped JPG next to it is left out */
const HDR_RE = /_HDR\.exr$/i

/** The map a file in a download is, by its name: `Concrete049_1K-JPG_NormalGL.jpg` is the normal map */
export function mapOfFile(name: string): MaterialMap | undefined {
  const match = /_([a-z]+)\.(?:jpe?g|png)$/i.exec(name)
  if (!match)
    return undefined
  const suffix = match[1]!.toLowerCase()
  return (Object.keys(MATERIAL_MAPS) as MaterialMap[]).find(map => MATERIAL_MAPS[map].toLowerCase() === suffix)
}

/** ambientCG, through the plugin's cache in its data directory */
export class AmbientCg {
  /** Thumbnails and downloads under way, so the same file is fetched once however many ask for it */
  private pending = new Map<string, Promise<unknown>>()

  constructor(private readonly ctx: AmbientCgContext, private readonly fetchImpl: typeof fetch = fetch) {}

  private cacheFile(...parts: string[]): string {
    return join(this.ctx.dataDir, ...parts)
  }

  /** Once at a time per `key`: who asks while it runs gets the same promise */
  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    let pending = this.pending.get(key) as Promise<T> | undefined
    if (!pending) {
      pending = run().finally(() => this.pending.delete(key))
      this.pending.set(key, pending)
    }
    return pending
  }

  private async request(url: string, timeout = REQUEST_TIMEOUT_MS, init: RequestInit = {}): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(timeout),
      })
    }
    catch (err) {
      throw new HttpError(502, `ambientCG can't be reached: ${(err as Error).message}`)
    }
    if (!res.ok && !(init.redirect === 'manual' && res.status >= 300 && res.status < 400)) {
      throw new HttpError(res.status === 404
        ? 404
        : 502, `ambientCG answered ${res.status} for ${url}`)
    }
    return res
  }

  /** JSON kept in `file` for a day. When ambientCG can't be reached, what was kept, however old */
  private async cached<T>(file: string, what: string, fetchFresh: () => Promise<T>): Promise<T> {
    const fresh = existsSync(file) && Date.now() - statSync(file).mtimeMs < LIST_TTL_MS
    if (!fresh) {
      try {
        writeAtomic(file, JSON.stringify(await fetchFresh()))
      }
      catch (err) {
        if (!existsSync(file))
          throw err
        this.ctx.logger.warn(`using the cached ${what}, ${(err as Error).message}`)
      }
    }
    return JSON.parse(readFileSync(file, 'utf8')) as T
  }

  private async page(query: string): Promise<RawPage> {
    const res = await this.request(`${API_BASE}/full_json?${query}`)
    try {
      return await res.json() as RawPage
    }
    catch {
      throw new HttpError(502, 'ambientCG answered with something that isn\'t JSON')
    }
  }

  /** Every asset of a kind, most popular first, as ambientCG orders them */
  list(kind: AssetKind): Promise<AmbientCgAsset[]> {
    return this.once(`list-${kind}`, () => this.cached(this.cacheFile('api', `${kind}.json`), `list of ${kind}`, async () => {
      const assets: AmbientCgAsset[] = []
      const seen = new Set<string>()
      // By what each page brought, should ambientCG answer with fewer than asked
      for (let offset = 0; ;) {
        const page = await this.page(`type=${API_TYPES[kind]}&sort=Popular&limit=${PAGE}&offset=${offset}&include=tagData,displayData,mapData,statisticsData`)
        const found = page.foundAssets ?? []
        offset += found.length
        for (const raw of found) {
          const id = raw.assetId
          if (!id || !ID_RE.test(id) || seen.has(id))
            continue
          seen.add(id)
          assets.push({
            id,
            name: raw.displayName || id,
            category: raw.displayCategory ?? '',
            tags: raw.tags ?? [],
            maps: raw.maps ?? [],
            downloads: raw.downloadCount ?? 0,
            released: raw.releaseDate ?? '',
          })
        }
        if (!found.length || offset >= (page.numberOfResults ?? 0))
          return assets
      }
    }))
  }

  /** The downloads of an asset, by attribute */
  private downloads(id: string): Promise<Downloads> {
    return this.cached(this.cacheFile('api', 'downloads', `${id}.json`), `downloads of ${id}`, async () => {
      const raw = (await this.page(`id=${encodeURIComponent(id)}&include=downloadData`)).foundAssets?.find(asset => asset.assetId === id)
      const downloads: Downloads = {}
      for (const folder of Object.values(raw?.downloadFolders ?? {})) {
        for (const file of folder.downloadFiletypeCategories?.zip?.downloads ?? []) {
          if (file.attribute && file.downloadLink)
            downloads[file.attribute] = { url: file.downloadLink, size: file.size }
        }
      }
      return downloads
    })
  }

  /** The thumbnail of an asset, from the cache, fetched on first ask */
  async thumbnail(id: string): Promise<string> {
    if (!ID_RE.test(id))
      throw new HttpError(400, `Not an ambientCG id: ${id}`)
    const file = this.cacheFile('thumbs', `${id}.png`)
    if (!existsSync(file)) {
      await this.once(file, async () => {
        const res = await this.request(thumbnailUrl(id))
        writeAtomic(file, new Uint8Array(await res.arrayBuffer()))
      })
    }
    return file
  }

  /** Check a download URL before fetching it: https, on one of ambientCG's hosts */
  private allowed(href: string, base?: string): URL {
    let url: URL
    try {
      url = new URL(href, base)
    }
    catch {
      throw new HttpError(502, `ambientCG listed a download without a valid URL: ${href}`)
    }
    if (url.protocol !== 'https:' || !DOWNLOAD_HOSTS.includes(url.hostname))
      throw new HttpError(502, `Not downloading ${url.href}: files only come from ${DOWNLOAD_HOSTS.join(', ')}`)
    return url
  }

  /** Stream `href` into `file`, following redirects only to ambientCG's hosts */
  private async downloadTo(href: string, file: string): Promise<void> {
    let url = this.allowed(href)
    let res: Response | undefined
    for (let hop = 0; ; hop++) {
      res = await this.request(url.href, DOWNLOAD_TIMEOUT_MS, { redirect: 'manual' })
      if (res.status < 300 || res.status >= 400)
        break
      const location = res.headers.get('location')
      if (!location || hop >= MAX_REDIRECTS)
        throw new HttpError(502, `ambientCG redirected ${href} nowhere, or too often`)
      url = this.allowed(location, url.href)
    }
    if (!res.body)
      throw new HttpError(502, `ambientCG sent nothing for ${href}`)
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    try {
      await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), createWriteStream(temp))
      renameSync(temp, file)
    }
    catch (err) {
      rmSync(temp, { force: true })
      throw err
    }
  }

  /**
   * The files of an asset at `attribute` that `pick` names, downloaded and taken out of the ZIP once. Kept in
   * `downloads/<id>/<attribute>/` with `maps.json` naming them; the ZIP itself (with its .blend, .usdc, the DirectX
   * normal map or the tonemapped preview) is deleted. Throws when it has no `required` file
   */
  private unpack(id: string, attribute: string, href: string, pick: (name: string) => string | undefined, required: string): Promise<{ dir: string, maps: Record<string, string> }> {
    const dir = this.cacheFile('downloads', id, attribute)
    const index = join(dir, 'maps.json')
    return this.once(dir, async () => {
      if (existsSync(index)) {
        return {
          dir,
          maps: JSON.parse(readFileSync(index, 'utf8')) as Record<string, string>,
        }
      }

      const zip = this.cacheFile('downloads', id, `${attribute}.zip`)
      await this.downloadTo(href, zip)
      try {
        const maps: Record<string, string> = {}
        for (const entry of zipEntries(zip)) {
          // The file's own name only: what directories it says it is in don't matter
          const name = posix.basename(entry.name.replace(/\\/g, '/'))
          const map = pick(name)
          if (!map || maps[map] || !/^[\w.-]+$/.test(name))
            continue
          writeAtomic(join(dir, name), readZipEntry(zip, entry))
          maps[map] = name
        }
        if (!maps[required]) {
          throw new HttpError(502, `ambientCG's ${attribute} download of ${id} has no ${required === 'hdr'
            ? '.exr'
            : `${required} map`}`)
        }
        writeAtomic(index, JSON.stringify(maps))
        return { dir, maps }
      }
      catch (err) {
        if (err instanceof HttpError)
          throw err
        throw new HttpError(502, `Could not unpack ambientCG's ${attribute} download of ${id}: ${(err as Error).message}`)
      }
      finally {
        rmSync(zip, { force: true })
      }
    })
  }

  /**
   * Import an asset: download it at `resolution` (or the closest smaller one it has), put its files in the plugin's
   * files directory, make a material graph for a material, and record it in the options. Importing again replaces the
   * files but keeps a graph that is already there, which may have been edited.
   */
  async import(id: string, kind: AssetKind, wanted: Resolution): Promise<ImportedAsset & { graphCreated?: boolean }> {
    if (!ID_RE.test(id))
      throw new HttpError(400, `Not an ambientCG id: ${id}`)
    if (!ASSET_KINDS.includes(kind))
      throw new HttpError(400, `Can't import ${kind}, only ${ASSET_KINDS.join(' and ')}`)
    if (!RESOLUTIONS.includes(wanted))
      throw new HttpError(400, `Not a resolution: ${wanted}`)

    const listed = (await this.list(kind)).find(asset => asset.id === id)
    if (!listed)
      throw new HttpError(404, `ambientCG has no ${kind.slice(0, -1)} ${id}`)

    const entry = await this.fetchFiles(id, kind, wanted, listed.name)

    let graphCreated = false
    if (kind === 'materials') {
      entry.graph = graphName(id)
      const file = join(this.ctx.projectRoot, 'graphs', `${entry.graph}.graph.json`)
      if (!existsSync(file)) {
        writeAtomic(file, `${JSON.stringify(materialGraph(id, Object.keys(entry.files) as MaterialMap[]), null, 2)}\n`)
        graphCreated = true
      }
    }

    this.ctx.updateOptions((options) => {
      options.imported = [
        ...importedAssets(options).filter(existing => existing.id !== id),
        entry,
      ]
    })
    this.ctx.logger.info(`imported ${id} at ${entry.resolution}`)
    return { ...entry, graphCreated }
  }

  /**
   * The files the release needs: those of the imports a scene uses, fetched again when they aren't here (they aren't
   * committed). Paths relative to the files directory
   */
  async release(usesResource: (name: string) => boolean): Promise<string[]> {
    const shipped: string[] = []
    for (const entry of importedAssets(this.ctx.options)) {
      const paths = Object.values(entry.files)
      // Imported before files moved out of the public directory: the build copies those anyway
      if (paths.some(path => path.startsWith('/')))
        continue
      if (!importedResources([entry], path => path).some(resource => usesResource(resource.name)))
        continue
      const present = () => paths.every(path => existsSync(join(this.ctx.filesDir, path)))
      if (!present()) {
        this.ctx.logger.info(`fetching ${entry.kind.slice(0, -1)} ${entry.id} at ${entry.resolution} for the release`)
        await this.fetchFiles(entry.id, entry.kind, entry.resolution, entry.name)
        if (!present())
          throw new Error(`${entry.id} doesn't have the files it was imported with any more: import it again`)
      }
      shipped.push(...paths)
    }
    return shipped
  }

  /** Download an asset at `wanted` or the closest smaller resolution, into `<files>/<id>/`, replacing what was there */
  private async fetchFiles(id: string, kind: AssetKind, wanted: Resolution, name: string): Promise<ImportedAsset> {
    // A material's JPG maps, an HDRI's .exr
    const attributeOf = (resolution: Resolution) => kind === 'materials'
      ? `${resolution}-JPG`
      : resolution
    const downloads = await this.downloads(id)
    const resolution = RESOLUTIONS.slice(0, RESOLUTIONS.indexOf(wanted) + 1).reverse().find(r => downloads[attributeOf(r)])
    if (!resolution)
      throw new HttpError(502, `ambientCG has no download of ${id} at ${wanted} or smaller`)
    const attribute = attributeOf(resolution)
    const { dir: cached, maps } = kind === 'materials'
      ? await this.unpack(id, attribute, downloads[attribute]!.url, mapOfFile, 'color')
      : await this.unpack(id, attribute, downloads[attribute]!.url, name => HDR_RE.test(name)
          ? 'hdr'
          : undefined, 'hdr')

    const entry: ImportedAsset = {
      id,
      kind,
      name,
      resolution,
      files: {},
    }

    // Replace what an earlier import of it put there: this directory is the plugin's own
    const dir = resolveInside(this.ctx.filesDir, id)!
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    for (const [key, file] of Object.entries(maps)) {
      linkFile(join(cached, file), join(dir, file))
      // Relative to the files directory, served at the plugin's asset URL
      entry.files[key as MaterialMap | 'hdr'] = `${id}/${file}`
    }
    return entry
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

/** The routes the editor panel calls, under `devPluginBase('@mavonengine/ambientcg')` */
export function ambientCgMiddleware(ctx: AmbientCgContext, ambientCg = new AmbientCg(ctx)): DevMiddleware {
  return async (req: IncomingMessage, res: ServerResponse, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const [, route, arg] = url.pathname.split('/')
    try {
      if (req.method === 'GET' && route === 'assets' && ASSET_KINDS.includes(arg as AssetKind))
        return sendJson(res, 200, { assets: await ambientCg.list(arg as AssetKind) })

      if (req.method === 'GET' && route === 'thumbs' && arg?.endsWith('.png')) {
        const file = await ambientCg.thumbnail(arg.slice(0, -'.png'.length))
        res.setHeader('Content-Type', 'image/png')
        res.setHeader('Cache-Control', 'max-age=604800')
        res.end(readFileSync(file))
        return
      }

      if (req.method === 'GET' && route === 'imported' && !arg) {
        return sendJson(res, 200, {
          imported: importedAssets(ctx.options),
        })
      }

      if (req.method === 'POST' && route === 'import' && !arg) {
        let body: { id?: unknown, kind?: unknown, resolution?: unknown }
        try {
          body = JSON.parse(await readBody(req, 4096))
        }
        catch {
          throw new HttpError(400, 'Send { id, kind, resolution } as JSON')
        }
        const imported = await ambientCg.import(String(body.id), String(body.kind ?? 'materials') as AssetKind, String(body.resolution ?? '1K') as Resolution)
        return sendJson(res, 200, { imported })
      }
    }
    catch (err) {
      const status = err instanceof HttpError
        ? err.status
        : 500
      if (status >= 500)
        ctx.logger.warn(`${req.method} ${req.url} failed: ${(err as Error).message}`)
      return sendJson(res, status, { error: (err as Error).message })
    }
    next()
  }
}

export default defineDevPlugin({
  name: 'ambientCG',
  middleware: ctx => ambientCgMiddleware(ctx),
  release: ctx => new AmbientCg(ctx).release(ctx.usesResource),
})
