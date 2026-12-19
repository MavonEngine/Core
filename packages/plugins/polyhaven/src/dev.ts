import type { DevMiddleware, DevPluginContext, PluginTool } from '@mavonengine/core/Plugins/types'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GltfJson } from './gltfAlpha'
import type { AssetKind, ImportedAsset, PolyHavenAsset, Resolution, TextureMap } from './shared'
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { readBody } from '@mavonengine/core/Plugins/devRequest'
import { resolveInside } from '@mavonengine/core/Plugins/ProjectConfig'
import { defineDevPlugin } from '@mavonengine/core/Plugins/types'
import { alphaImages, withAlphaImages } from './gltfAlpha'
import {
  API_BASE,
  ASSET_KINDS,
  DOWNLOAD_HOSTS,
  graphName,
  ID_RE,
  importedAssets,
  importedResources,
  matches,
  RESOLUTIONS,
  TEXTURE_MAPS,
  textureGraph,
  thumbnailUrl,
  USER_AGENT,
} from './shared'

/*
 * The plugin's dev entry, in the client's Vite dev server. The editor's panel only ever talks to this, never to Poly
 * Haven: it fetches the asset lists, thumbnails and files once and keeps them in `.mavonengine/plugins/<package>/`,
 * and on import copies the files into the plugin's files directory (`.mavonengine/plugins/<package>/files/`, not
 * committed), which the dev server serves at `/plugins/<package>/`. The imports whose files aren't there, on a fresh
 * clone or after a pull, are fetched again when the dev server starts and when mavonengine.json changes. The release
 * fetches again those the scenes use.
 */

/** How long the asset lists and file lists are used before asking Poly Haven again */
const LIST_TTL_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000

/** A file of an asset as `/files/<id>` describes it, the part used here */
interface RemoteFile {
  url: string
  size?: number
  include?: Record<string, RemoteFile>
}
type FileTree = Record<string, Record<string, Record<string, RemoteFile>>>

interface RawAsset {
  name?: string
  categories?: string[]
  tags?: string[]
  authors?: Record<string, string>
  max_resolution?: number[]
  download_count?: number
  date_published?: number
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The part of the dev context this uses, so tests can make one */
export type PolyHavenContext = Pick<DevPluginContext, 'dataDir' | 'filesDir' | 'projectRoot' | 'options' | 'logger' | 'updateOptions' | 'notify'>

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

/** Poly Haven, through the plugin's cache in its data directory */
export class PolyHaven {
  /** Thumbnails and downloads under way, so the same file is fetched once however many ask for it */
  private pending = new Map<string, Promise<void>>()

  /** Imports and restores, one after the other: two of the same asset would replace each other's files */
  private queue: Promise<unknown> = Promise.resolve()
  /** The restore under way, and whether the options changed since it started */
  private restoring: Promise<ImportedAsset[]> | undefined
  private restoreAgain = false
  /** Imports a restore failed for, as `<id>@<resolution>`: not tried again until the dev server restarts */
  private unrestorable = new Set<string>()

  constructor(private readonly ctx: PolyHavenContext, private readonly fetchImpl: typeof fetch = fetch) {}

  private cacheFile(...parts: string[]): string {
    return join(this.ctx.dataDir, ...parts)
  }

  private async request(url: string, timeout = REQUEST_TIMEOUT_MS): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(timeout),
      })
    }
    catch (err) {
      throw new HttpError(502, `Poly Haven can't be reached: ${(err as Error).message}`)
    }
    if (!res.ok) {
      throw new HttpError(res.status === 404
        ? 404
        : 502, `Poly Haven answered ${res.status} for ${url}`)
    }
    return res
  }

  /** JSON from the API, kept in `file` for a day. When Poly Haven can't be reached, what was kept, however old */
  private async cachedJson<T>(path: string, file: string): Promise<T> {
    const fresh = existsSync(file) && Date.now() - statSync(file).mtimeMs < LIST_TTL_MS
    if (!fresh) {
      try {
        const text = await (await this.request(`${API_BASE}${path}`)).text()
        JSON.parse(text)
        writeAtomic(file, text)
      }
      catch (err) {
        if (!existsSync(file))
          throw err
        this.ctx.logger.warn(`using the cached ${path}, ${(err as Error).message}`)
      }
    }
    return JSON.parse(readFileSync(file, 'utf8')) as T
  }

  /** Every asset of a kind, most downloaded first */
  async list(kind: AssetKind): Promise<PolyHavenAsset[]> {
    const raw = await this.cachedJson<Record<string, RawAsset>>(`/assets?t=${kind}`, this.cacheFile('api', `assets-${kind}.json`))
    return Object.entries(raw)
      .filter(([id]) => ID_RE.test(id))
      .map(([id, asset]) => ({
        id,
        name: asset.name ?? id,
        categories: asset.categories ?? [],
        tags: asset.tags ?? [],
        authors: Object.keys(asset.authors ?? {}),
        maxResolution: asset.max_resolution?.[0],
        downloads: asset.download_count ?? 0,
        published: asset.date_published ?? 0,
      }))
      .sort((a, b) => b.downloads - a.downloads)
  }

  private files(id: string): Promise<FileTree> {
    return this.cachedJson<FileTree>(`/files/${id}`, this.cacheFile('api', 'files', `${id}.json`))
  }

  /** Fetch `url` into `file` once, unless it is there already */
  private fetchOnce(url: string, file: string, timeout = DOWNLOAD_TIMEOUT_MS): Promise<void> {
    if (existsSync(file))
      return Promise.resolve()
    let pending = this.pending.get(file)
    if (!pending) {
      pending = (async () => {
        const res = await this.request(url, timeout)
        writeAtomic(file, new Uint8Array(await res.arrayBuffer()))
      })().finally(() => this.pending.delete(file))
      this.pending.set(file, pending)
    }
    return pending
  }

  /** The thumbnail of an asset, from the cache, fetched on first ask */
  async thumbnail(id: string): Promise<string> {
    if (!ID_RE.test(id))
      throw new HttpError(400, `Not a Poly Haven id: ${id}`)
    const file = this.cacheFile('thumbs', `${id}.png`)
    await this.fetchOnce(thumbnailUrl(id), file, REQUEST_TIMEOUT_MS)
    return file
  }

  /** A file of an asset, downloaded once into the cache. Only from Poly Haven's download host */
  private async download(id: string, resolution: Resolution, remote: RemoteFile, path: string): Promise<string> {
    let url: URL
    try {
      url = new URL(remote.url)
    }
    catch {
      throw new HttpError(502, `Poly Haven listed a file without a valid URL for ${id}`)
    }
    if (url.protocol !== 'https:' || !DOWNLOAD_HOSTS.includes(url.hostname))
      throw new HttpError(502, `Not downloading ${url.href}: files only come from ${DOWNLOAD_HOSTS.join(', ')}`)

    const base = this.cacheFile('downloads', id, resolution)
    const file = resolveInside(base, path)
    if (!file)
      throw new HttpError(502, `Poly Haven listed a file outside the asset's directory: ${path}`)
    await this.fetchOnce(url.href, file)
    return file
  }

  /**
   * Import an asset: download its files at `resolution` (or the closest smaller one it has), put them in the plugin's
   * files directory, make a material graph for a texture, and record it in the options. Importing again replaces the
   * files but keeps a graph that is already there, which may have been edited.
   */
  async import(id: string, kind: AssetKind, wanted: Resolution): Promise<ImportedAsset & { graphCreated?: boolean }> {
    if (!ID_RE.test(id))
      throw new HttpError(400, `Not a Poly Haven id: ${id}`)
    if (!ASSET_KINDS.includes(kind))
      throw new HttpError(400, `Can't import ${kind}, only ${ASSET_KINDS.join(' and ')}`)
    if (!RESOLUTIONS.includes(wanted))
      throw new HttpError(400, `Not a resolution: ${wanted}`)

    const listed = (await this.list(kind)).find(asset => asset.id === id)
    if (!listed)
      throw new HttpError(404, `Poly Haven has no ${kind.slice(0, -1)} ${id}`)

    return this.exclusive(() => this.importListed(id, kind, wanted, listed.name))
  }

  private async importListed(id: string, kind: AssetKind, wanted: Resolution, name: string): Promise<ImportedAsset & { graphCreated?: boolean }> {
    const entry = await this.fetchFiles(id, kind, wanted, name)

    let graphCreated = false
    if (kind === 'textures') {
      entry.graph = graphName(id)
      const file = join(this.ctx.projectRoot, 'graphs', `${entry.graph}.graph.json`)
      if (!existsSync(file)) {
        writeAtomic(file, `${JSON.stringify(textureGraph(id, Object.keys(entry.files) as TextureMap[]), null, 2)}\n`)
        graphCreated = true
      }
    }

    this.ctx.updateOptions((options) => {
      options.imported = [
        ...importedAssets(options).filter(existing => existing.id !== id),
        entry,
      ]
    })
    this.ctx.logger.info(`imported ${kind.slice(0, -1)} ${id} at ${entry.resolution}`)
    return { ...entry, graphCreated }
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run, run)
    this.queue = result.catch(() => {})
    return result
  }

  /** Whether the files an import was recorded with are in the files directory */
  private present(entry: ImportedAsset): boolean {
    return existsSync(resolveInside(this.ctx.filesDir, entry.id)!)
      && Object.values(entry.files).every(path => existsSync(join(this.ctx.filesDir, path)))
  }

  /**
   * Fetch again the imports whose files aren't here: they aren't committed, so the imports of a fresh clone, or the
   * ones someone else made that a pull brought in, are only named in the options. Every import, used by a scene or
   * not, since the game loads them all in dev. Tells the open pages which ones it restored, and resolves with them.
   * One that can't be fetched is warned about once and left out. Asked again while it runs, it goes over the options
   * once more when it is done
   */
  restore(): Promise<ImportedAsset[]> {
    if (this.restoring) {
      this.restoreAgain = true
      return this.restoring
    }
    this.restoring = (async () => {
      const restored: ImportedAsset[] = []
      do {
        this.restoreAgain = false
        restored.push(...await this.restoreMissing())
      } while (this.restoreAgain)
      if (restored.length)
        this.ctx.notify('restored', restored)
      return restored
    })().finally(() => {
      this.restoring = undefined
    })
    return this.restoring
  }

  private async restoreMissing(): Promise<ImportedAsset[]> {
    const restored: ImportedAsset[] = []
    for (const { id } of importedAssets(this.ctx.options)) {
      await this.exclusive(async () => {
        // As the options have it now: an import may have replaced it while this waited
        const entry = importedAssets(this.ctx.options).find(existing => existing.id === id)
        // Imported before files moved out of the public directory: those are committed
        if (!entry || Object.values(entry.files).some(path => path.startsWith('/')) || this.present(entry))
          return
        const key = `${entry.id}@${entry.resolution}`
        if (this.unrestorable.has(key))
          return
        this.ctx.logger.info(`fetching ${entry.kind.slice(0, -1)} ${entry.id} at ${entry.resolution}, which the project imported but this machine doesn't have`)
        try {
          await this.fetchFiles(entry.id, entry.kind, entry.resolution, entry.name)
          if (!this.present(entry))
            throw new Error(`Poly Haven doesn't have the files it was imported with any more`)
          restored.push(entry)
        }
        catch (err) {
          this.unrestorable.add(key)
          this.ctx.logger.warn(`could not fetch ${entry.id}: ${(err as Error).message}. Import it again from the Poly Haven panel`)
        }
      })
    }
    return restored
  }

  /**
   * The files the release needs: those of the imports a scene uses, fetched again when they aren't here (they aren't
   * committed). Paths relative to the files directory
   */
  async release(usesResource: (name: string) => boolean): Promise<string[]> {
    const shipped: string[] = []
    for (const entry of importedAssets(this.ctx.options)) {
      // Imported before files moved out of the public directory: the build copies those anyway
      if (Object.values(entry.files).some(path => path.startsWith('/')))
        continue
      if (!importedResources([entry], path => path).some(resource => usesResource(resource.name)))
        continue
      const dir = resolveInside(this.ctx.filesDir, entry.id)!
      if (!this.present(entry)) {
        this.ctx.logger.info(`fetching ${entry.kind.slice(0, -1)} ${entry.id} at ${entry.resolution} for the release`)
        await this.fetchFiles(entry.id, entry.kind, entry.resolution, entry.name)
        if (!this.present(entry))
          throw new Error(`${entry.id} doesn't have the files it was imported with any more: import it again`)
      }
      shipped.push(...listFiles(dir).map(file => `${entry.id}/${file}`))
    }
    return shipped
  }

  /** Download an asset at `wanted` or the closest smaller resolution, into `<files>/<id>/`, replacing what was there */
  private async fetchFiles(id: string, kind: AssetKind, wanted: Resolution, name: string): Promise<ImportedAsset> {
    const tree = await this.files(id)
    // The first of the wanted resolution and the smaller ones that the asset has
    const pick = <T>(byResolution: Record<string, T> | undefined): [Resolution, T] | undefined => {
      for (const resolution of RESOLUTIONS.slice(0, RESOLUTIONS.indexOf(wanted) + 1).reverse()) {
        if (byResolution?.[resolution])
          return [resolution, byResolution[resolution]]
      }
      return undefined
    }

    // Files to copy into the files directory: [path there, cached file]
    const copies: [string, string][] = []
    const entry: ImportedAsset = {
      id,
      kind,
      name,
      resolution: wanted,
      files: {},
    }
    // Relative to the files directory, served at the plugin's asset URL
    const urlOf = (path: string) => `${id}/${path}`

    if (kind === 'textures') {
      const maps = (Object.keys(TEXTURE_MAPS) as TextureMap[]).flatMap((map) => {
        const found = pick(tree[TEXTURE_MAPS[map]])
        const jpg = found?.[1].jpg
        return jpg
          ? [
              { map, resolution: found![0], jpg },
            ]
          : []
      })
      if (!maps.some(({ map }) => map === 'diff'))
        throw new HttpError(502, `Poly Haven has no base color of ${id} at ${wanted} or smaller`)
      entry.resolution = maps.find(({ map }) => map === 'diff')!.resolution
      for (const { map, resolution, jpg } of maps) {
        const name = basename(new URL(jpg.url).pathname)
        copies.push([name, await this.download(id, resolution, jpg, name)])
        entry.files[map] = urlOf(name)
      }
    }
    else if (kind === 'hdris') {
      const found = pick(tree.hdri)
      const hdr = found?.[1].hdr
      if (!hdr)
        throw new HttpError(502, `Poly Haven has no .hdr of ${id} at ${wanted} or smaller`)
      entry.resolution = found![0]
      const name = `${id}_${entry.resolution}.hdr`
      copies.push([name, await this.download(id, entry.resolution, hdr, name)])
      entry.files.hdr = urlOf(name)
    }
    else {
      const found = pick(tree.gltf)
      const gltf = found?.[1].gltf
      if (!gltf)
        throw new HttpError(502, `Poly Haven has no glTF of ${id} at ${wanted} or smaller`)
      entry.resolution = found![0]
      const name = `${id}_${entry.resolution}.gltf`
      const cachedGltf = await this.download(id, entry.resolution, gltf, name)
      // The .bin and textures, at the paths the .gltf refers to them by
      for (const [path, file] of Object.entries(gltf.include ?? {}))
        copies.push([path, await this.download(id, entry.resolution, file, path)])

      // Cut-out base colors as PNGs, which have the alpha the JPGs lack
      let json: GltfJson
      try {
        json = JSON.parse(readFileSync(cachedGltf, 'utf8')) as GltfJson
      }
      catch {
        throw new HttpError(502, `Poly Haven's glTF of ${id} isn't JSON`)
      }
      // An asset with an Alpha map is cut out, whatever its glTF says
      const alpha = alphaImages(json, id, entry.resolution, !!tree.Alpha)
      for (const image of alpha) {
        // A model of one part lists its base color as `Diffuse`, like a texture, though its file says `diff`
        const png = (tree[image.map] ?? (image.map === 'diff'
          ? tree.Diffuse
          : undefined))?.[entry.resolution]?.png
        if (!png) {
          this.ctx.logger.warn(`no PNG of ${image.map} for ${id}, its cut-out shows as a solid card`)
          continue
        }
        copies.push([image.png, await this.download(id, entry.resolution, png, image.png)])
      }
      const usable = alpha.filter(image => copies.some(([path]) => path === image.png))
      if (usable.length) {
        const patched = this.cacheFile('downloads', id, entry.resolution, `${id}_${entry.resolution}.alpha.gltf`)
        writeAtomic(patched, JSON.stringify(withAlphaImages(json, usable)))
        copies.push([name, patched])
      }
      else {
        copies.push([name, cachedGltf])
      }
      entry.files.gltf = urlOf(name)
    }

    // Replace what an earlier import of it put there: this directory is the plugin's own
    const dir = resolveInside(this.ctx.filesDir, id)!
    rmSync(dir, { recursive: true, force: true })
    for (const [path, cached] of copies) {
      const target = resolveInside(dir, path)
      if (!target)
        throw new HttpError(502, `Poly Haven listed a file outside the asset's directory: ${path}`)
      mkdirSync(dirname(target), { recursive: true })
      linkFile(cached, target)
    }

    return entry
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

/** The routes the editor panel calls, under `devPluginBase('@mavonengine/polyhaven')` */
export function polyHavenMiddleware(ctx: PolyHavenContext, polyHaven = new PolyHaven(ctx)): DevMiddleware {
  return async (req: IncomingMessage, res: ServerResponse, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const [, route, arg] = url.pathname.split('/')
    try {
      if (req.method === 'GET' && route === 'assets' && ASSET_KINDS.includes(arg as AssetKind))
        return sendJson(res, 200, { assets: await polyHaven.list(arg as AssetKind) })

      if (req.method === 'GET' && route === 'thumbs' && arg?.endsWith('.png')) {
        const file = await polyHaven.thumbnail(arg.slice(0, -'.png'.length))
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
          body = JSON.parse(await readBody(req, 4096)) as typeof body
        }
        catch {
          throw new HttpError(400, 'Send { id, kind, resolution } as JSON')
        }
        const imported = await polyHaven.import(String(body.id), String(body.kind) as AssetKind, String(body.resolution ?? '1k') as Resolution)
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

/** Every file under `dir`, relative to it, with / between directories */
function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(item => item.isDirectory()
    ? listFiles(dir, `${prefix}${item.name}/`)
    : [`${prefix}${item.name}`])
}

/** Search results are cut off at this many */
const MAX_RESULTS = 100

/** What the game loads for an import, by name: what a scene or a Texture node names */
function resourcesOf(entry: ImportedAsset) {
  return importedResources([entry], path => path).map(({ name, type }) => ({ name, type }))
}

/**
 * The plugin's tools for AI assistants, through `mavonengine mcp`: `polyhaven_search`, `polyhaven_import` and
 * `polyhaven_imported`. An import is sent to the open game pages, which load it like the panel does
 */
export function polyHavenTools(ctx: PolyHavenContext, polyHaven = new PolyHaven(ctx)): PluginTool[] {
  return [
    {
      name: 'search',
      title: 'Search Poly Haven',
      description: 'Search Poly Haven\'s CC0 assets: textures (PBR materials), models (glTF) or HDRIs (environment maps that light the scene). Every word of the query must appear in the name, id, tags or categories. Most downloaded first. Use the id with polyhaven_import.',
      input: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ASSET_KINDS, description: 'What to search' },
          query: { type: 'string', description: 'Words to match, e.g. "red brick" or "forest sunset". Empty lists everything' },
          category: { type: 'string', description: 'Only this category, e.g. "brick" or "outdoor"' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_RESULTS,
            description: 'How many to return, default 20',
          },
        },
        required: ['kind'],
      },
      readOnly: true,
      openWorld: true,
      async run(args) {
        const kind = String(args.kind) as AssetKind
        if (!ASSET_KINDS.includes(kind))
          throw new Error(`kind must be one of ${ASSET_KINDS.join(', ')}`)
        const query = typeof args.query === 'string'
          ? args.query
          : ''
        const category = typeof args.category === 'string'
          ? args.category.toLowerCase()
          : ''
        const limit = Math.min(MAX_RESULTS, Math.max(1, Number(args.limit) || 20))
        const found = (await polyHaven.list(kind)).filter(asset => matches(asset, query)
          && (!category || asset.categories.some(c => c.toLowerCase() === category)))
        const imported = new Set(importedAssets(ctx.options).map(entry => entry.id))
        return {
          total: found.length,
          assets: found.slice(0, limit).map(asset => ({
            id: asset.id,
            name: asset.name,
            categories: asset.categories,
            tags: asset.tags.slice(0, 10),
            maxResolution: asset.maxResolution,
            imported: imported.has(asset.id),
          })),
        }
      },
    },
    {
      name: 'import',
      title: 'Import from Poly Haven',
      description: 'Import a Poly Haven asset into the project, like the editor\'s Import button: downloads it at the resolution (or the largest smaller one it has), keeps the files in .mavonengine (not committed, fetched again by the release build), records it in mavonengine.json and loads it into the open editor. A texture also gets a material graph to put on a primitive (its materialGraph prop). A model loads as a gltfModel resource to place, an HDRI as an hdrTexture resource for the scene\'s environment setting. Importing again replaces the files and keeps an existing graph.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The asset\'s id, from polyhaven_search' },
          kind: { type: 'string', enum: ASSET_KINDS },
          resolution: { type: 'string', enum: RESOLUTIONS, description: 'Default 1k. HDRIs light well at 1k; 4k or more to look good as a background' },
        },
        required: ['id', 'kind'],
      },
      openWorld: true,
      async run(args) {
        const { graphCreated, ...entry } = await polyHaven.import(String(args.id), String(args.kind) as AssetKind, String(args.resolution ?? '1k') as Resolution)
        ctx.notify('imported', entry)
        return {
          imported: entry,
          resources: resourcesOf(entry),
          ...(entry.graph
            ? { graph: entry.graph, graphCreated }
            : {}),
        }
      },
    },
    {
      name: 'imported',
      title: 'Poly Haven imports',
      description: 'What the project has imported from Poly Haven: each asset with its resolution, the resources it loads as (what scenes and Texture nodes name) and, for a texture, its material graph.',
      readOnly: true,
      run() {
        return {
          imported: importedAssets(ctx.options).map(entry => ({
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            resolution: entry.resolution,
            resources: resourcesOf(entry),
            ...(entry.graph
              ? { graph: entry.graph }
              : {}),
          })),
        }
      },
    },
  ]
}

/** One PolyHaven per dev context, so the panel and the tools share its downloads under way */
const instances = new WeakMap<object, PolyHaven>()
function polyHavenOf(ctx: PolyHavenContext): PolyHaven {
  let polyHaven = instances.get(ctx)
  if (!polyHaven) {
    polyHaven = new PolyHaven(ctx)
    instances.set(ctx, polyHaven)
  }
  return polyHaven
}

export default defineDevPlugin({
  name: 'Poly Haven',
  // The imports this machine doesn't have the files of yet: at the start, and when a pull brought more. Not waited for
  setup: ctx => void polyHavenOf(ctx).restore(),
  configChanged: ctx => void polyHavenOf(ctx).restore(),
  middleware: ctx => polyHavenMiddleware(ctx, polyHavenOf(ctx)),
  mcpTools: ctx => polyHavenTools(ctx, polyHavenOf(ctx)),
  release: ctx => new PolyHaven(ctx).release(ctx.usesResource),
})
