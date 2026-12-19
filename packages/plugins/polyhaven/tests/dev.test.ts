import type { PolyHavenContext } from '../src/dev'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpError, PolyHaven, polyHavenTools } from '../src/dev'
import { USER_AGENT } from '../src/shared'

/** What the tools answer, as these tests read it */
interface Found { total: number, assets: { id: string, imported?: boolean }[] }
interface Imported { resources: unknown[], graph?: string, imported: { graphCreated?: boolean } }
interface Listed { imported: unknown[] }

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const DL = 'https://dl.polyhaven.org/file/ph-assets'

const ASSETS = {
  textures: {
    rock_wall: {
      name: 'Rock Wall',
      categories: ['rock'],
      tags: ['wall'],
      authors: { Someone: 'All' },
      download_count: 5,
    },
    brick: {
      name: 'Brick',
      categories: ['brick'],
      tags: [],
      authors: {},
      download_count: 50,
    },
  },
  hdris: {
    sky: {
      name: 'Sky',
      categories: ['skies'],
      tags: [],
      authors: {},
      download_count: 3,
    },
  },
  models: {
    fern: {
      name: 'Fern',
      categories: ['plants'],
      tags: [],
      authors: {},
      download_count: 2,
    },
    crate: {
      name: 'Crate',
      categories: ['props'],
      tags: [],
      authors: {},
      download_count: 1,
    },
  },
}

function jpg(path: string) {
  return {
    jpg: { url: `${DL}/${path}`, size: 3 },
  }
}

const FILES: Record<string, unknown> = {
  rock_wall: {
    Diffuse: {
      '1k': jpg('Textures/jpg/1k/rock_wall/rock_wall_diff_1k.jpg'),
      '2k': jpg('Textures/jpg/2k/rock_wall/rock_wall_diff_2k.jpg'),
    },
    nor_gl: {
      '1k': jpg('Textures/jpg/1k/rock_wall/rock_wall_nor_gl_1k.jpg'),
    },
    arm: {
      '1k': jpg('Textures/jpg/1k/rock_wall/rock_wall_arm_1k.jpg'),
    },
    Displacement: {
      '1k': jpg('Textures/jpg/1k/rock_wall/rock_wall_disp_1k.jpg'),
    },
  },
  crate: {
    gltf: {
      '1k': {
        gltf: {
          url: `${DL}/Models/gltf/1k/crate/crate_1k.gltf`,
          include: {
            'crate.bin': { url: `${DL}/Models/gltf/8k/crate/crate.bin` },
            'textures/crate_diff_1k.jpg': { url: `${DL}/Models/jpg/1k/crate/crate_diff_1k.jpg` },
          },
        },
      },
    },
  },
  sky: {
    hdri: {
      '1k': {
        hdr: { url: `${DL}/HDRIs/hdr/1k/sky_1k.hdr` },
        exr: { url: `${DL}/HDRIs/exr/1k/sky_1k.exr` },
      },
      '2k': {
        hdr: { url: `${DL}/HDRIs/hdr/2k/sky_2k.hdr` },
      },
    },
  },
  fern: {
    leaves_diff: {
      '1k': {
        jpg: { url: `${DL}/Models/jpg/1k/fern/fern_leaves_diff_1k.jpg` },
        png: { url: `${DL}/Models/png/1k/fern/fern_leaves_diff_1k.png` },
      },
    },
    gltf: {
      '1k': {
        gltf: {
          url: `${DL}/Models/gltf/1k/fern/fern_1k.gltf`,
          include: {
            'fern.bin': { url: `${DL}/Models/gltf/8k/fern/fern.bin` },
            'textures/fern_stem_diff_1k.jpg': { url: `${DL}/Models/jpg/1k/fern/fern_stem_diff_1k.jpg` },
            'textures/fern_leaves_diff_1k.jpg': { url: `${DL}/Models/jpg/1k/fern/fern_leaves_diff_1k.jpg` },
          },
        },
      },
    },
  },
  evil: {
    gltf: {
      '1k': {
        gltf: {
          url: `${DL}/x.gltf`,
          include: {
            '../../escape.js': { url: `${DL}/x.js` },
          },
        },
      },
    },
  },
  elsewhere: {
    Diffuse: {
      '1k': {
        jpg: { url: 'https://example.com/diff.jpg' },
      },
    },
  },
}

/** The .gltf files, by name: a fern whose leaves are cut out by alpha */
const GLTFS: Record<string, unknown> = {
  'fern_1k.gltf': {
    materials: [
      {
        name: 'stem',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
        },
      },
      {
        name: 'leaves',
        alphaMode: 'BLEND',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 1 },
        },
      },
    ],
    textures: [
      { source: 0 },
      { source: 1 },
    ],
    images: [
      { uri: 'textures/fern_stem_diff_1k.jpg', mimeType: 'image/jpeg' },
      { uri: 'textures/fern_leaves_diff_1k.jpg', mimeType: 'image/jpeg' },
    ],
  },
}

function setup(files = FILES) {
  const root = mkdtempSync(join(tmpdir(), 'mavonengine-polyhaven-'))
  dirs.push(root)
  let options: Record<string, unknown> = {}
  const ctx: PolyHavenContext = {
    projectRoot: root,
    filesDir: join(root, '.mavonengine', 'plugins', '@mavonengine', 'polyhaven', 'files'),
    dataDir: join(root, '.mavonengine', 'plugins', '@mavonengine', 'polyhaven'),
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
    if (url.hostname === 'api.polyhaven.com' && url.pathname === '/assets')
      return Response.json(ASSETS[url.searchParams.get('t') as keyof typeof ASSETS])
    if (url.hostname === 'api.polyhaven.com' && url.pathname.startsWith('/files/'))
      return Response.json(files[url.pathname.slice('/files/'.length)] ?? {})
    if (url.hostname === 'cdn.polyhaven.com')
      return new Response(`thumb of ${url.pathname}`)
    if (url.hostname === 'dl.polyhaven.org') {
      const name = url.pathname.split('/').pop()!
      if (name.endsWith('.gltf'))
        return Response.json(GLTFS[name] ?? {})
      return new Response(`bytes of ${name}`)
    }
    return new Response('not found', { status: 404 })
  })
  return {
    ctx,
    root,
    fetchMock,
    polyHaven: new PolyHaven(ctx, fetchMock as typeof fetch),
    options: () => options,
  }
}

const calls = (fetchMock: ReturnType<typeof vi.fn>, host: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(host)).length

describe('the asset lists', () => {
  it('are fetched once and kept in the data directory', async () => {
    const { ctx, fetchMock, polyHaven } = setup()
    const list = await polyHaven.list('textures')
    expect(list.map(asset => asset.id)).toEqual(['brick', 'rock_wall'])
    expect(list[1]).toMatchObject({
      name: 'Rock Wall',
      authors: ['Someone'],
      categories: ['rock'],
    })

    await polyHaven.list('textures')
    expect(calls(fetchMock, 'api.polyhaven.com')).toBe(1)
    expect(existsSync(join(ctx.dataDir, 'api', 'assets-textures.json'))).toBe(true)
  })

  it('fall back to the cached copy when Poly Haven is down', async () => {
    const { ctx, fetchMock, polyHaven } = setup()
    await polyHaven.list('models')
    const file = join(ctx.dataDir, 'api', 'assets-models.json')
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    utimesSync(file, old, old)
    fetchMock.mockRejectedValueOnce(new Error('offline'))

    expect((await polyHaven.list('models')).map(asset => asset.id)).toEqual(['fern', 'crate'])
    expect(ctx.logger.warn).toHaveBeenCalled()
  })
})

describe('thumbnails', () => {
  it('are fetched once, however many ask at the same time', async () => {
    const { fetchMock, polyHaven } = setup()
    const [a, b] = await Promise.all([
      polyHaven.thumbnail('brick'),
      polyHaven.thumbnail('brick'),
    ])
    await polyHaven.thumbnail('brick')
    expect(a).toBe(b)
    expect(readFileSync(a, 'utf8')).toBe('thumb of /asset_img/thumbs/brick.png')
    expect(calls(fetchMock, 'cdn.polyhaven.com')).toBe(1)
  })

  it('only for Poly Haven ids', async () => {
    const { polyHaven } = setup()
    await expect(polyHaven.thumbnail('../../etc/passwd')).rejects.toBeInstanceOf(HttpError)
  })
})

describe('importing', () => {
  it('a texture copies its maps into the public directory, makes a graph and records it', async () => {
    const { ctx, root, polyHaven, options } = setup()
    const imported = await polyHaven.import('rock_wall', 'textures', '2k')

    // The base color at 2k, the other maps at the largest below it they have
    expect(imported).toMatchObject({
      id: 'rock_wall',
      resolution: '2k',
      graph: 'polyhaven_rock_wall',
      graphCreated: true,
      files: {
        diff: 'rock_wall/rock_wall_diff_2k.jpg',
        nor: 'rock_wall/rock_wall_nor_gl_1k.jpg',
        arm: 'rock_wall/rock_wall_arm_1k.jpg',
        disp: 'rock_wall/rock_wall_disp_1k.jpg',
      },
    })
    expect(readFileSync(join(ctx.filesDir, 'rock_wall/rock_wall_diff_2k.jpg'), 'utf8')).toBe('bytes of rock_wall_diff_2k.jpg')
    expect(existsSync(join(ctx.dataDir, 'downloads', 'rock_wall', '2k', 'rock_wall_diff_2k.jpg'))).toBe(true)
    // The same data as the cached download, not a second copy
    expect(statSync(join(ctx.filesDir, 'rock_wall/rock_wall_diff_2k.jpg')).ino).toBe(statSync(join(ctx.dataDir, 'downloads', 'rock_wall', '2k', 'rock_wall_diff_2k.jpg')).ino)

    const graph = JSON.parse(readFileSync(join(root, 'graphs', 'polyhaven_rock_wall.graph.json'), 'utf8'))
    expect(graph).toMatchObject({ kind: 'material', name: 'polyhaven_rock_wall' })

    const { graphCreated: _, ...recorded } = imported
    expect(options().imported).toEqual([recorded])
  })

  it('again keeps an edited graph, replaces the files and downloads nothing it has', async () => {
    const { root, ctx, fetchMock, polyHaven, options } = setup()
    await polyHaven.import('rock_wall', 'textures', '2k')
    const graphFile = join(root, 'graphs', 'polyhaven_rock_wall.graph.json')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(graphFile, '{"edited":true}')
    const downloads = calls(fetchMock, 'dl.polyhaven.org')

    const again = await polyHaven.import('rock_wall', 'textures', '1k')
    expect(again.graphCreated).toBe(false)
    expect(readFileSync(graphFile, 'utf8')).toBe('{"edited":true}')
    expect(existsSync(join(ctx.filesDir, 'rock_wall/rock_wall_diff_2k.jpg'))).toBe(false)
    expect(existsSync(join(ctx.filesDir, 'rock_wall/rock_wall_diff_1k.jpg'))).toBe(true)
    // Only the 1k base color is new
    expect(calls(fetchMock, 'dl.polyhaven.org')).toBe(downloads + 1)
    expect((options().imported as unknown[]).length).toBe(1)
  })

  it('a model copies the glTF with what it includes, at their paths', async () => {
    const { ctx, polyHaven } = setup()
    const imported = await polyHaven.import('crate', 'models', '4k')
    expect(imported).toMatchObject({
      resolution: '1k',
      files: { gltf: 'crate/crate_1k.gltf' },
    })
    expect(imported.graph).toBeUndefined()
    for (const file of ['crate_1k.gltf', 'crate.bin', 'textures/crate_diff_1k.jpg'])
      expect(existsSync(join(ctx.filesDir, 'crate', file))).toBe(true)
  })

  it('a model cut out by alpha gets the PNG of its base color, which has the alpha', async () => {
    const { ctx, polyHaven } = setup()
    await polyHaven.import('fern', 'models', '1k')
    const dir = join(ctx.filesDir, 'fern')
    expect(readFileSync(join(dir, 'textures/fern_leaves_diff_1k.png'), 'utf8')).toBe('bytes of fern_leaves_diff_1k.png')

    const gltf = JSON.parse(readFileSync(join(dir, 'fern_1k.gltf'), 'utf8')) as { images: { uri: string }[], materials: unknown[] }
    expect(gltf.images[1]).toEqual({ uri: 'textures/fern_leaves_diff_1k.png', mimeType: 'image/png' })
    expect(gltf.materials[1]).toMatchObject({ alphaMode: 'MASK', alphaCutoff: 0.5 })
    // The opaque stem keeps its JPG
    expect(gltf.images[0].uri).toBe('textures/fern_stem_diff_1k.jpg')
  })

  it('an HDRI copies its .hdr', async () => {
    const { ctx, polyHaven, options } = setup()
    const imported = await polyHaven.import('sky', 'hdris', '4k')
    expect(imported).toMatchObject({
      kind: 'hdris',
      resolution: '2k',
      files: { hdr: 'sky/sky_2k.hdr' },
    })
    expect(imported.graph).toBeUndefined()
    expect(readFileSync(join(ctx.filesDir, 'sky/sky_2k.hdr'), 'utf8')).toBe('bytes of sky_2k.hdr')
    expect(options().imported).toHaveLength(1)
  })

  it('refuses files outside the asset\'s directory or from another host', async () => {
    const { root, polyHaven } = setup()
    ;(ASSETS.models as Record<string, unknown>).evil = { name: 'Evil' }
    ;(ASSETS.textures as Record<string, unknown>).elsewhere = { name: 'Elsewhere' }
    try {
      await expect(polyHaven.import('evil', 'models', '1k')).rejects.toThrow(/outside/)
      await expect(polyHaven.import('elsewhere', 'textures', '1k')).rejects.toThrow(/only come from dl.polyhaven.org/)
      expect(existsSync(join(root, 'escape.js'))).toBe(false)
    }
    finally {
      delete (ASSETS.models as Record<string, unknown>).evil
      delete (ASSETS.textures as Record<string, unknown>).elsewhere
    }
  })

  it('turns away what isn\'t an asset', async () => {
    const { polyHaven } = setup()
    await expect(polyHaven.import('nope', 'textures', '1k')).rejects.toMatchObject({ status: 404 })
    await expect(polyHaven.import('brick', 'brushes' as 'textures', '1k')).rejects.toMatchObject({ status: 400 })
    await expect(polyHaven.import('brick', 'textures', '16k' as '1k')).rejects.toMatchObject({ status: 400 })
  })
})

describe('the release', () => {
  it('ships the files of the imports the scenes use, fetching again those that are missing', async () => {
    const { ctx, fetchMock, polyHaven } = setup()
    await polyHaven.import('rock_wall', 'textures', '1k')
    await polyHaven.import('crate', 'models', '1k')
    await polyHaven.import('sky', 'hdris', '1k')
    // A fresh clone: the files directory isn't committed
    const { rmSync: remove } = await import('node:fs')
    remove(ctx.filesDir, { recursive: true, force: true })
    remove(join(ctx.dataDir, 'downloads'), { recursive: true, force: true })
    const downloads = calls(fetchMock, 'dl.polyhaven.org')

    const used = new Set(['polyhaven_rock_wall_diff', 'polyhaven_crate'])
    const shipped = await polyHaven.release(name => used.has(name))

    expect(shipped.sort()).toEqual([
      'crate/crate.bin',
      'crate/crate_1k.gltf',
      'crate/textures/crate_diff_1k.jpg',
      'rock_wall/rock_wall_arm_1k.jpg',
      'rock_wall/rock_wall_diff_1k.jpg',
      'rock_wall/rock_wall_disp_1k.jpg',
      'rock_wall/rock_wall_nor_gl_1k.jpg',
    ])
    for (const path of shipped)
      expect(existsSync(join(ctx.filesDir, path)), path).toBe(true)
    // The HDRI nothing uses isn't fetched
    expect(existsSync(join(ctx.filesDir, 'sky'))).toBe(false)
    expect(calls(fetchMock, 'dl.polyhaven.org')).toBeGreaterThan(downloads)

    // Everything there now: nothing more is downloaded
    const after = calls(fetchMock, 'dl.polyhaven.org')
    await polyHaven.release(name => used.has(name))
    expect(calls(fetchMock, 'dl.polyhaven.org')).toBe(after)
  })

  it('leaves imports from the public directory to the build', async () => {
    const { ctx, polyHaven } = setup()
    ctx.updateOptions((options) => {
      options.imported = [
        {
          id: 'old',
          kind: 'textures',
          name: 'Old',
          resolution: '1k',
          files: { diff: '/polyhaven/old/d.jpg' },
        },
      ]
    })
    expect(await polyHaven.release(() => true)).toEqual([])
  })
})

describe('restoring', () => {
  it('fetches again the imports this machine has no files of, and tells the open pages', async () => {
    const { ctx, fetchMock, polyHaven } = setup()
    await polyHaven.import('rock_wall', 'textures', '1k')
    await polyHaven.import('crate', 'models', '1k')
    await polyHaven.import('sky', 'hdris', '1k')
    // Nothing is missing: nothing to do, nothing said
    expect(await polyHaven.restore()).toEqual([])
    expect(ctx.notify).not.toHaveBeenCalled()

    // A pull brought the crate and the sky: they are in the options, their files aren't here
    rmSync(join(ctx.filesDir, 'crate'), { recursive: true, force: true })
    rmSync(join(ctx.filesDir, 'sky'), { recursive: true, force: true })
    rmSync(join(ctx.dataDir, 'downloads'), { recursive: true, force: true })
    const before = structuredClone(ctx.options)
    const downloads = calls(fetchMock, 'dl.polyhaven.org')

    const restored = await polyHaven.restore()

    expect(restored.map(entry => entry.id)).toEqual(['crate', 'sky'])
    for (const entry of restored) {
      for (const path of Object.values(entry.files))
        expect(existsSync(join(ctx.filesDir, path)), path).toBe(true)
    }
    expect(existsSync(join(ctx.filesDir, 'crate', 'textures', 'crate_diff_1k.jpg'))).toBe(true)
    expect(calls(fetchMock, 'dl.polyhaven.org')).toBeGreaterThan(downloads)
    // What is committed stays as it was
    expect(ctx.options).toEqual(before)
    expect(ctx.notify).toHaveBeenCalledTimes(1)
    expect(ctx.notify).toHaveBeenCalledWith('restored', restored)

    const after = calls(fetchMock, 'dl.polyhaven.org')
    expect(await polyHaven.restore()).toEqual([])
    expect(calls(fetchMock, 'dl.polyhaven.org')).toBe(after)
  })

  it('warns once about an import it can\'t fetch, and restores the others', async () => {
    const { ctx, fetchMock, polyHaven } = setup()
    await polyHaven.import('sky', 'hdris', '1k')
    ctx.updateOptions((options) => {
      options.imported = [
        {
          id: 'gone',
          kind: 'textures',
          name: 'Gone',
          resolution: '1k',
          files: { diff: 'gone/gone_diff_1k.jpg' },
        },
        {
          id: 'old',
          kind: 'textures',
          name: 'Old',
          resolution: '1k',
          files: { diff: '/polyhaven/old/d.jpg' },
        },
        ...(options.imported as unknown[]),
      ]
    })
    rmSync(ctx.filesDir, { recursive: true, force: true })

    expect((await polyHaven.restore()).map(entry => entry.id)).toEqual(['sky'])
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.logger.warn).mock.calls[0]![0]).toContain('could not fetch gone')

    // Asked again on every write of mavonengine.json: the one that failed is left alone
    const requests = fetchMock.mock.calls.length
    expect(await polyHaven.restore()).toEqual([])
    expect(fetchMock.mock.calls.length).toBe(requests)
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
  })

  it('asked while it runs, goes over the options once more', async () => {
    const { ctx, polyHaven } = setup()
    await polyHaven.import('rock_wall', 'textures', '1k')
    await polyHaven.import('sky', 'hdris', '1k')
    const both = structuredClone(ctx.options)
    rmSync(ctx.filesDir, { recursive: true, force: true })
    // The options a first pull left, then a second one while the first restore runs
    ctx.updateOptions((options) => {
      options.imported = (options.imported as { id: string }[]).filter(entry => entry.id === 'rock_wall')
    })

    const first = polyHaven.restore()
    ctx.updateOptions((options) => {
      options.imported = both.imported
    })
    const second = polyHaven.restore()

    expect(second).toBe(first)
    expect((await first).map(entry => entry.id).sort()).toEqual(['rock_wall', 'sky'])
    expect(ctx.notify).toHaveBeenCalledTimes(1)
  })
})

describe('the MCP tools', () => {
  const tool = (tools: ReturnType<typeof polyHavenTools>, name: string) => tools.find(t => t.name === name)!

  it('search the catalog, import into the project and tell the open pages, and list the imports', async () => {
    const { ctx, polyHaven } = setup()
    const tools = polyHavenTools(ctx, polyHaven)
    expect(tools.map(t => t.name)).toEqual(['search', 'import', 'imported'])
    expect(tool(tools, 'search').readOnly).toBe(true)
    expect(tool(tools, 'import').readOnly).toBeFalsy()

    const all = await tool(tools, 'search').run({ kind: 'textures' }) as Found
    expect(all.total).toBe(2)
    expect(all.assets.map(a => a.id)).toEqual(['brick', 'rock_wall'])
    const rocks = await tool(tools, 'search').run({
      kind: 'textures',
      query: 'wall',
      category: 'ROCK',
      limit: 5,
    }) as Found
    expect(rocks.assets).toEqual([
      expect.objectContaining({ id: 'rock_wall', name: 'Rock Wall', imported: false }),
    ])
    await expect(tool(tools, 'search').run({ kind: 'brushes' })).rejects.toThrow(/kind must be/)

    const result = await tool(tools, 'import').run({ id: 'rock_wall', kind: 'textures' }) as Imported
    expect(result).toMatchObject({ graph: 'polyhaven_rock_wall', graphCreated: true })
    expect(result.resources).toContainEqual({ name: 'polyhaven_rock_wall_diff', type: 'texture' })
    expect(ctx.notify).toHaveBeenCalledWith('imported', result.imported)
    expect(result.imported.graphCreated).toBeUndefined()

    expect((await tool(tools, 'search').run({ kind: 'textures', query: 'wall' }) as Found).assets[0].imported).toBe(true)
    const listed = await tool(tools, 'imported').run({}) as Listed
    expect(listed.imported).toEqual([
      expect.objectContaining({
        id: 'rock_wall',
        kind: 'textures',
        resolution: '1k',
        graph: 'polyhaven_rock_wall',
      }),
    ])
  })
})
