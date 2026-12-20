import type { AmbientCgContext } from '../src/dev'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AmbientCg, ambientCgTools, HttpError, mapOfFile } from '../src/dev'
import { USER_AGENT } from '../src/shared'
import { makeZip } from './zip'

/** What the tools answer, as these tests read it */
interface Found { total: number, assets: { id: string, imported?: boolean }[] }
interface Imported { resources: unknown[], graph?: string, imported: { graphCreated?: boolean } }
interface Listed { imported: unknown[] }

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const STORAGE = 'https://acg-download.struffelproductions.com/file/ambientCG-Web/download'

function raw(id: string, name: string, maps: string[], downloadCount: number) {
  return {
    assetId: id,
    displayName: name,
    displayCategory: name.split(' ')[0],
    tags: [
      name.toLowerCase(),
    ],
    maps,
    downloadCount,
    releaseDate: '2026-01-01 00:00:00',
  }
}

/** Every material, in ambientCG's order, more than a page of them */
const MATERIALS = [
  raw('Concrete049', 'Concrete 049', [
    'color',
    'normal',
    'roughness',
    'ambient-occlusion',
    'displacement',
  ], 50),
  raw('Metal064', 'Metal 064', [
    'color',
    'normal',
    'roughness',
    'metalness',
  ], 40),
  raw('Leaves001', 'Leaves 001', ['color', 'opacity'], 30),
]

const HDRIS = [
  raw('EveningSky049', 'Evening Sky HDRI', [], 20),
]

/** The download attributes each asset has */
const ATTRIBUTES: Record<string, string[]> = {
  Concrete049: ['1K-JPG', '2K-JPG', '1K-PNG'],
  Metal064: ['1K-JPG'],
  Leaves001: ['1K-JPG'],
  EveningSky049: ['1K', '2K', '16K'],
}

function zipOf(id: string, attribute: string) {
  const prefix = `${id}_${attribute}`
  if (id === 'EveningSky049') {
    return makeZip({
      [`${prefix}_HDR.exr`]: `exr ${attribute}`,
      [`${prefix}_TONEMAPPED.jpg`]: 'preview',
      [`${prefix}.blend`]: 'blender file',
    })
  }
  if (id === 'Leaves001') {
    // Odd names: a directory that tries to escape, and no color map
    return makeZip({ [`../../${prefix}_Opacity.jpg`]: 'opacity' })
  }
  return makeZip({
    [`${prefix}_Color.jpg`]: `color ${attribute}`,
    [`${prefix}_NormalGL.jpg`]: 'normal gl',
    [`${prefix}_NormalDX.jpg`]: 'normal dx',
    [`${prefix}_Roughness.jpg`]: 'roughness',
    ...(id === 'Metal064'
      ? { [`${prefix}_Metalness.jpg`]: 'metalness' }
      : {
          [`${prefix}_AmbientOcclusion.jpg`]: 'ao',
          [`${prefix}_Displacement.jpg`]: 'height',
        }),
    [`${prefix}.blend`]: 'blender file',
    [`${id}.png`]: 'preview',
  })
}

function setup({ pageSize, redirectTo }: { pageSize?: number, redirectTo?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mavonengine-ambientcg-'))
  dirs.push(root)
  let options: Record<string, unknown> = {}
  const ctx: AmbientCgContext = {
    projectRoot: root,
    filesDir: join(root, '.mavonengine', 'plugins', '@mavonengine', 'ambientcg', 'files'),
    dataDir: join(root, '.mavonengine', 'plugins', '@mavonengine', 'ambientcg'),
    get options() {
      return options
    },
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    notify: vi.fn(),
    updateOptions(change) {
      const copy = structuredClone(options)
      if (change(copy) === false)
        return false
      options = copy
      return true
    },
  }
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    expect(new Headers(init?.headers).get('User-Agent')).toBe(USER_AGENT)
    if (url.hostname === 'ambientcg.com' && url.pathname === '/api/v2/full_json') {
      const id = url.searchParams.get('id')
      if (id) {
        const found = [
          ...MATERIALS,
          ...HDRIS,
        ].filter(asset => asset.assetId === id).map(asset => ({
          ...asset,
          downloadFolders: {
            default: {
              downloadFiletypeCategories: {
                zip: {
                  downloads: (ATTRIBUTES[id] ?? []).map(attribute => ({
                    attribute,
                    downloadLink: `https://ambientcg.com/get?file=${id}_${attribute}.zip`,
                    size: 3,
                  })),
                },
              },
            },
          },
        }))
        return Response.json({ numberOfResults: found.length, foundAssets: found })
      }
      expect(['Material', 'HDRI']).toContain(url.searchParams.get('type'))
      const all = url.searchParams.get('type') === 'HDRI'
        ? HDRIS
        : MATERIALS
      // A smaller page than asked, to see it go on to the next one
      const offset = Number(url.searchParams.get('offset'))
      const size = pageSize ?? Number(url.searchParams.get('limit'))
      return Response.json({
        numberOfResults: all.length,
        foundAssets: all.slice(offset, offset + size),
      })
    }
    if (url.hostname === 'ambientcg.com' && url.pathname === '/get') {
      expect(init?.redirect).toBe('manual')
      const file = url.searchParams.get('file')!
      return new Response(null, {
        status: 302,
        headers: { location: redirectTo ?? `${STORAGE}/${file.split('_')[0]}_abc/${file}` },
      })
    }
    if (url.hostname === 'acg-download.struffelproductions.com') {
      const [, id, attribute] = /\/(\w+?)_([^_]+)\.zip$/.exec(url.pathname)!
      return new Response(zipOf(id!, attribute!))
    }
    if (url.hostname === 'acg-media.struffelproductions.com')
      return new Response(`thumb of ${url.pathname.split('/').pop()}`)
    return new Response('not found', { status: 404 })
  })
  return {
    ctx,
    root,
    fetchMock,
    ambientCg: new AmbientCg(ctx, fetchMock as typeof fetch),
    options: () => options,
  }
}

const calls = (fetchMock: ReturnType<typeof vi.fn>, match: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(match)).length

describe('the material list', () => {
  it('is fetched page by page once and kept in the data directory', async () => {
    const { ctx, fetchMock, ambientCg } = setup({ pageSize: 2 })
    const list = await ambientCg.list('materials')
    expect(list.map(asset => asset.id)).toEqual(['Concrete049', 'Metal064', 'Leaves001'])
    expect(list[0]).toMatchObject({
      name: 'Concrete 049',
      category: 'Concrete',
      maps: [
        'color',
        'normal',
        'roughness',
        'ambient-occlusion',
        'displacement',
      ],
    })
    expect(calls(fetchMock, 'full_json')).toBe(2)

    await ambientCg.list('materials')
    expect(calls(fetchMock, 'full_json')).toBe(2)
    expect(existsSync(join(ctx.dataDir, 'api', 'materials.json'))).toBe(true)
  })

  it('falls back to the cached copy when ambientCG is down', async () => {
    const { ctx, fetchMock, ambientCg } = setup()
    await ambientCg.list('materials')
    const file = join(ctx.dataDir, 'api', 'materials.json')
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    utimesSync(file, old, old)
    fetchMock.mockRejectedValueOnce(new Error('offline'))

    expect((await ambientCg.list('materials')).length).toBe(3)
    expect(ctx.logger.warn).toHaveBeenCalled()
  })
})

describe('thumbnails', () => {
  it('are fetched once, however many ask at the same time', async () => {
    const { fetchMock, ambientCg } = setup()
    const [a, b] = await Promise.all([
      ambientCg.thumbnail('Metal064'),
      ambientCg.thumbnail('Metal064'),
    ])
    await ambientCg.thumbnail('Metal064')
    expect(a).toBe(b)
    expect(readFileSync(a, 'utf8')).toBe('thumb of Metal064.png')
    expect(calls(fetchMock, 'acg-media')).toBe(1)
  })

  it('only for ambientCG ids', async () => {
    const { ambientCg } = setup()
    await expect(ambientCg.thumbnail('../../etc/passwd')).rejects.toBeInstanceOf(HttpError)
  })
})

describe('mapOfFile', () => {
  it('knows the maps by their suffix, and leaves out the rest', () => {
    expect(mapOfFile('Concrete049_1K-JPG_Color.jpg')).toBe('color')
    expect(mapOfFile('Concrete049_1K-JPG_NormalGL.jpg')).toBe('normal')
    expect(mapOfFile('Concrete049_1K-JPG_AmbientOcclusion.jpg')).toBe('ao')
    expect(mapOfFile('Concrete049_1K-JPG_NormalDX.jpg')).toBeUndefined()
    expect(mapOfFile('Concrete049_1K-JPG.blend')).toBeUndefined()
    expect(mapOfFile('Concrete049.png')).toBeUndefined()
  })
})

describe('importing', () => {
  it('takes the maps out of the download, copies them into the public directory, makes a graph and records it', async () => {
    const { ctx, root, ambientCg, options } = setup()
    const imported = await ambientCg.import('Concrete049', 'materials', '2K')

    expect(imported).toMatchObject({
      id: 'Concrete049',
      name: 'Concrete 049',
      resolution: '2K',
      graph: 'ambientcg_Concrete049',
      graphCreated: true,
      files: {
        color: 'Concrete049/Concrete049_2K-JPG_Color.jpg',
        normal: 'Concrete049/Concrete049_2K-JPG_NormalGL.jpg',
        roughness: 'Concrete049/Concrete049_2K-JPG_Roughness.jpg',
        ao: 'Concrete049/Concrete049_2K-JPG_AmbientOcclusion.jpg',
        displacement: 'Concrete049/Concrete049_2K-JPG_Displacement.jpg',
      },
    })
    const dir = join(ctx.filesDir, 'Concrete049')
    expect(readFileSync(join(dir, 'Concrete049_2K-JPG_Color.jpg'), 'utf8')).toBe('color 2K-JPG')
    // Only the maps: not the DirectX normal map, the .blend or the preview
    expect(readdirSync(dir).sort()).toHaveLength(5)
    // The ZIP is gone from the cache, the maps are kept
    const cached = join(ctx.dataDir, 'downloads', 'Concrete049')
    expect(readdirSync(cached)).toEqual(['2K-JPG'])
    expect(existsSync(join(cached, '2K-JPG', 'maps.json'))).toBe(true)
    // The same data as the cached map, not a second copy
    expect(statSync(join(dir, 'Concrete049_2K-JPG_Color.jpg')).ino).toBe(statSync(join(cached, '2K-JPG', 'Concrete049_2K-JPG_Color.jpg')).ino)

    const graph = JSON.parse(readFileSync(join(root, 'graphs', 'ambientcg_Concrete049.graph.json'), 'utf8'))
    expect(graph).toMatchObject({ kind: 'material', name: 'ambientcg_Concrete049' })

    const { graphCreated: _, ...recorded } = imported
    expect(options().imported).toEqual([recorded])
  })

  it('takes the largest resolution it has up to the one asked for', async () => {
    const { ambientCg } = setup()
    const imported = await ambientCg.import('Metal064', 'materials', '8K')
    expect(imported.resolution).toBe('1K')
    expect(imported.files.metalness).toBe('Metal064/Metal064_1K-JPG_Metalness.jpg')
  })

  it('again keeps an edited graph, replaces the files and downloads nothing it has', async () => {
    const { root, ctx, fetchMock, ambientCg, options } = setup()
    await ambientCg.import('Concrete049', 'materials', '2K')
    const graphFile = join(root, 'graphs', 'ambientcg_Concrete049.graph.json')
    writeFileSync(graphFile, '{"edited":true}')

    const again = await ambientCg.import('Concrete049', 'materials', '1K')
    expect(again.graphCreated).toBe(false)
    expect(readFileSync(graphFile, 'utf8')).toBe('{"edited":true}')
    expect(existsSync(join(ctx.filesDir, 'Concrete049/Concrete049_2K-JPG_Color.jpg'))).toBe(false)
    expect(existsSync(join(ctx.filesDir, 'Concrete049/Concrete049_1K-JPG_Color.jpg'))).toBe(true)
    expect(calls(fetchMock, '/get?')).toBe(2)

    // Both resolutions are cached now: nothing is downloaded
    await ambientCg.import('Concrete049', 'materials', '2K')
    expect(calls(fetchMock, '/get?')).toBe(2)
    expect((options().imported as unknown[]).length).toBe(1)
  })

  it('downloads the same material once when asked twice at the same time', async () => {
    const { fetchMock, ambientCg } = setup()
    await Promise.all([
      ambientCg.import('Metal064', 'materials', '1K'),
      ambientCg.import('Metal064', 'materials', '1K'),
    ])
    expect(calls(fetchMock, '/get?')).toBe(1)
  })

  it('refuses a redirect away from ambientCG\'s hosts', async () => {
    const { ctx, ambientCg } = setup({ redirectTo: 'https://example.com/evil.zip' })
    await expect(ambientCg.import('Metal064', 'materials', '1K')).rejects.toThrow(/files only come from/)
    expect(existsSync(ctx.filesDir)).toBe(false)
  })

  it('keeps files inside the asset\'s directory, and needs a color map', async () => {
    const { root, ctx, ambientCg } = setup()
    await expect(ambientCg.import('Leaves001', 'materials', '1K')).rejects.toThrow(/no color map/)
    expect(existsSync(join(ctx.dataDir, 'downloads', 'Leaves001_1K-JPG_Opacity.jpg'))).toBe(false)
    expect(existsSync(join(root, '.mavonengine', 'Leaves001_1K-JPG_Opacity.jpg'))).toBe(false)
    expect(existsSync(join(ctx.dataDir, 'downloads', 'Leaves001', '1K-JPG.zip'))).toBe(false)
  })

  it('an HDRI copies the .exr out of its download, and makes no graph', async () => {
    const { ctx, root, ambientCg, options } = setup()
    const imported = await ambientCg.import('EveningSky049', 'hdris', '8K')
    expect(imported).toMatchObject({
      id: 'EveningSky049',
      kind: 'hdris',
      resolution: '2K',
      files: { hdr: 'EveningSky049/EveningSky049_2K_HDR.exr' },
    })
    expect(imported.graph).toBeUndefined()
    expect(readdirSync(join(ctx.filesDir, 'EveningSky049'))).toEqual(['EveningSky049_2K_HDR.exr'])
    expect(readFileSync(join(ctx.filesDir, 'EveningSky049/EveningSky049_2K_HDR.exr'), 'utf8')).toBe('exr 2K')
    expect(existsSync(join(root, 'graphs'))).toBe(false)
    expect(options().imported).toHaveLength(1)
  })

  it('turns away what isn\'t a material', async () => {
    const { ambientCg } = setup()
    await expect(ambientCg.import('Nope001', 'materials', '1K')).rejects.toMatchObject({ status: 404 })
    await expect(ambientCg.import('../evil', 'materials', '1K')).rejects.toMatchObject({ status: 400 })
    await expect(ambientCg.import('Metal064', 'materials', '16K' as '1K')).rejects.toMatchObject({ status: 400 })
    await expect(ambientCg.import('Metal064', 'models' as 'materials', '1K')).rejects.toMatchObject({ status: 400 })
    // A material asked for as an HDRI
    await expect(ambientCg.import('Metal064', 'hdris', '1K')).rejects.toMatchObject({ status: 404 })
  })
})

describe('the release', () => {
  it('ships the files of the imports the scenes use, fetching again those that are missing', async () => {
    const { ctx, fetchMock, ambientCg } = setup()
    await ambientCg.import('Concrete049', 'materials', '1K')
    await ambientCg.import('Metal064', 'materials', '1K')
    await ambientCg.import('EveningSky049', 'hdris', '1K')
    // A fresh clone: the files directory and the cache aren't committed
    rmSync(join(ctx.dataDir), { recursive: true, force: true })
    const downloads = calls(fetchMock, '/get?')

    const used = new Set(['ambientcg_Concrete049_color', 'ambientcg_EveningSky049'])
    const shipped = await ambientCg.release(name => used.has(name))

    expect(shipped.sort()).toEqual([
      'Concrete049/Concrete049_1K-JPG_AmbientOcclusion.jpg',
      'Concrete049/Concrete049_1K-JPG_Color.jpg',
      'Concrete049/Concrete049_1K-JPG_Displacement.jpg',
      'Concrete049/Concrete049_1K-JPG_NormalGL.jpg',
      'Concrete049/Concrete049_1K-JPG_Roughness.jpg',
      'EveningSky049/EveningSky049_1K_HDR.exr',
    ])
    for (const path of shipped)
      expect(existsSync(join(ctx.filesDir, path)), path).toBe(true)
    // Metal064, which nothing uses, isn't fetched
    expect(existsSync(join(ctx.filesDir, 'Metal064'))).toBe(false)
    expect(calls(fetchMock, '/get?')).toBe(downloads + 2)

    await ambientCg.release(name => used.has(name))
    expect(calls(fetchMock, '/get?')).toBe(downloads + 2)
  })

  it('leaves imports from the public directory to the build', async () => {
    const { ctx, ambientCg } = setup()
    ctx.updateOptions((options) => {
      options.imported = [
        {
          id: 'Old001',
          kind: 'materials',
          name: 'Old',
          resolution: '1K',
          files: { color: '/ambientcg/Old001/c.jpg' },
        },
      ]
    })
    expect(await ambientCg.release(() => true)).toEqual([])
  })
})

describe('restoring', () => {
  it('fetches again the imports this machine has no files of, and tells the open pages', async () => {
    const { ctx, fetchMock, ambientCg } = setup()
    await ambientCg.import('Concrete049', 'materials', '1K')
    await ambientCg.import('Metal064', 'materials', '1K')
    await ambientCg.import('EveningSky049', 'hdris', '1K')
    expect(await ambientCg.restore()).toEqual([])
    expect(ctx.notify).not.toHaveBeenCalled()

    // A pull brought the metal and the sky: they are in the options, their files aren't here
    rmSync(join(ctx.filesDir, 'Metal064'), { recursive: true, force: true })
    rmSync(join(ctx.filesDir, 'EveningSky049'), { recursive: true, force: true })
    rmSync(join(ctx.dataDir, 'downloads'), { recursive: true, force: true })
    const before = structuredClone(ctx.options)
    const downloads = calls(fetchMock, '/get?')

    const restored = await ambientCg.restore()

    expect(restored.map(entry => entry.id)).toEqual(['Metal064', 'EveningSky049'])
    for (const entry of restored) {
      for (const path of Object.values(entry.files))
        expect(existsSync(join(ctx.filesDir, path)), path).toBe(true)
    }
    expect(calls(fetchMock, '/get?')).toBe(downloads + 2)
    // What is committed stays as it was
    expect(ctx.options).toEqual(before)
    expect(ctx.notify).toHaveBeenCalledTimes(1)
    expect(ctx.notify).toHaveBeenCalledWith('restored', restored)

    expect(await ambientCg.restore()).toEqual([])
    expect(calls(fetchMock, '/get?')).toBe(downloads + 2)
  })

  it('warns once about an import it can\'t fetch, and restores the others', async () => {
    const { ctx, fetchMock, ambientCg } = setup()
    await ambientCg.import('EveningSky049', 'hdris', '1K')
    ctx.updateOptions((options) => {
      options.imported = [
        {
          id: 'Gone001',
          kind: 'materials',
          name: 'Gone',
          resolution: '1K',
          files: { color: 'Gone001/Gone001_1K-JPG_Color.jpg' },
        },
        {
          id: 'Old001',
          kind: 'materials',
          name: 'Old',
          resolution: '1K',
          files: { color: '/ambientcg/Old001/c.jpg' },
        },
        ...(options.imported as unknown[]),
      ]
    })
    rmSync(ctx.filesDir, { recursive: true, force: true })

    expect((await ambientCg.restore()).map(entry => entry.id)).toEqual(['EveningSky049'])
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.logger.warn).mock.calls[0]![0]).toContain('could not fetch Gone001')

    // Asked again on every write of mavonengine.json: the one that failed is left alone
    const requests = fetchMock.mock.calls.length
    expect(await ambientCg.restore()).toEqual([])
    expect(fetchMock.mock.calls.length).toBe(requests)
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
  })
})

describe('the MCP tools', () => {
  const tool = (tools: ReturnType<typeof ambientCgTools>, name: string) => tools.find(t => t.name === name)!

  it('search the catalog, import into the project and tell the open pages, and list the imports', async () => {
    const { ctx, ambientCg } = setup()
    const tools = ambientCgTools(ctx, ambientCg)
    expect(tools.map(t => t.name)).toEqual(['search', 'import', 'imported'])

    const metal = await tool(tools, 'search').run({ kind: 'materials', query: 'metal', category: 'METAL' }) as Found
    expect(metal.assets).toEqual([
      expect.objectContaining({ id: 'Metal064', category: 'Metal', imported: false }),
    ])
    expect((await tool(tools, 'search').run({ kind: 'hdris' }) as Found).assets.map(a => a.id)).toEqual(['EveningSky049'])
    await expect(tool(tools, 'search').run({ kind: 'models' })).rejects.toThrow(/kind must be/)

    const result = await tool(tools, 'import').run({ id: 'EveningSky049', kind: 'hdris' }) as Imported
    expect(result.resources).toEqual([
      { name: 'ambientcg_EveningSky049', type: 'hdrTexture' },
    ])
    expect(result.graph).toBeUndefined()
    expect(ctx.notify).toHaveBeenCalledWith('imported', result.imported)

    const listed = await tool(tools, 'imported').run({}) as Listed
    expect(listed.imported).toEqual([
      expect.objectContaining({ id: 'EveningSky049', kind: 'hdris', resolution: '1K' }),
    ])
  })
})
