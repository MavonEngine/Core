import { Mesh, MeshBasicMaterial, SphereGeometry } from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MaterialGraphLibrary } from '../../src/Graph/Material/MaterialGraphs'
import { parseGraphData } from '../../src/Graph/types'

vi.mock('../../src/Game', () => ({
  default: {
    instance: () => ({
      resources: { items: {} },
      resourcesReady: async () => {},
    }),
  },
}))

function graph(color: number[]) {
  return parseGraphData({
    kind: 'material',
    name: 'lava',
    nodes: [
      { id: 'out', type: 'material.output' },
      {
        id: 'c',
        type: 'input.color',
        values: { value: color },
      },
    ],
    edges: [
      {
        from: { node: 'c', port: 'value' },
        to: { node: 'out', port: 'color' },
      },
    ],
  })
}

/** A graph whose roughness is its `tiling` parameter, enough to see the parameter's uniform */
function tiledGraph() {
  return parseGraphData({
    kind: 'material',
    name: 'wood',
    nodes: [
      { id: 'out', type: 'material.output' },
      {
        id: 'p',
        type: 'input.parameter',
        values: { name: 'tiling' },
      },
    ],
    edges: [
      {
        from: { node: 'p', port: 'value' },
        to: { node: 'out', port: 'roughness' },
      },
    ],
    parameters: [
      { name: 'tiling', type: 'float', default: 1 },
    ],
  })
}

describe('materialGraphLibrary', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('loads a graph by name once and shares its material between meshes', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(graph([1, 0, 0]))))
    vi.stubGlobal('fetch', fetch)
    const library = new MaterialGraphLibrary()
    const a = new Mesh(new SphereGeometry(), new MeshBasicMaterial())
    const b = new Mesh(new SphereGeometry(), new MeshBasicMaterial())

    const [ma, mb] = await Promise.all([
      library.apply(a, 'lava'),
      library.apply(b, 'lava'),
    ])

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/graphs/lava.graph.json', { cache: 'no-store' })
    expect(ma).toBe(mb)
    expect(a.material).toBe(ma)
    expect(library.graphOf(a)).toBe('lava')
  })

  it('puts a changed graph on every mesh using it, but not on released ones', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(graph([1, 0, 0])))))
    const library = new MaterialGraphLibrary()
    const used = new Mesh()
    const released = new Mesh()
    const old = await library.apply(used, 'lava')
    await library.apply(released, 'lava')
    library.release(released)
    const dispose = vi.spyOn(old, 'dispose')
    const changed = vi.fn()
    library.subscribe(changed)

    const { material } = library.set('lava', graph([0, 0, 1]))

    expect(used.material).toBe(material)
    expect(released.material).toBe(old)
    expect(dispose).toHaveBeenCalled()
    expect(changed).toHaveBeenCalled()
  })

  it('leaves the mesh as it was when the graph doesn\'t load', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404, statusText: 'Not Found' })))
    const library = new MaterialGraphLibrary()
    const own = new MeshBasicMaterial()
    const mesh = new Mesh(new SphereGeometry(), own)

    await expect(library.apply(mesh, 'missing')).rejects.toThrow('404 Not Found')
    expect(mesh.material).toBe(own)
    expect(library.graphOf(mesh)).toBeUndefined()
  })

  describe('parameter overrides', () => {
    function library() {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(tiledGraph()))))
      return new MaterialGraphLibrary()
    }

    it('gives a mesh with overrides a material of its own, others keep sharing', async () => {
      const lib = library()
      const shared = new Mesh()
      const tiled = new Mesh()

      const sharedMaterial = await lib.apply(shared, 'wood')
      const own = await lib.apply(tiled, 'wood', { tiling: 4 })

      expect(own).not.toBe(sharedMaterial)
      expect(tiled.material).toBe(own)
      expect(lib.parametersOf(tiled)).toEqual({ tiling: 4 })
      expect((await lib.load('wood')).parameters.tiling.value).toBe(1)
    })

    it('updates its own material in place, and shares again without overrides', async () => {
      const lib = library()
      const mesh = new Mesh()
      const own = await lib.apply(mesh, 'wood', { tiling: 4 })
      const dispose = vi.spyOn(own, 'dispose')

      lib.setParameters(mesh, { tiling: 8 })
      expect(mesh.material).toBe(own)

      lib.setParameters(mesh, {})
      expect(mesh.material).toBe((await lib.load('wood')).material)
      expect(dispose).toHaveBeenCalled()
    })

    it('uses overrides set while the graph loads', async () => {
      const lib = library()
      const mesh = new Mesh()
      const pending = lib.apply(mesh, 'wood')
      lib.setParameters(mesh, { tiling: 3 })

      const material = await pending

      expect(material).not.toBe((await lib.load('wood')).material)
      expect(lib.parametersOf(mesh)).toEqual({ tiling: 3 })
    })

    it('compiles its own material again, with its overrides, when the graph changes', async () => {
      const lib = library()
      const mesh = new Mesh()
      const before = await lib.apply(mesh, 'wood', { tiling: 4 })
      const dispose = vi.spyOn(before, 'dispose')

      const { material: shared } = lib.set('wood', tiledGraph())

      expect(mesh.material).not.toBe(before)
      expect(mesh.material).not.toBe(shared)
      expect(dispose).toHaveBeenCalled()
      expect(lib.parametersOf(mesh)).toEqual({ tiling: 4 })
    })

    it('disposes its own material when released', async () => {
      const lib = library()
      const mesh = new Mesh()
      const own = await lib.apply(mesh, 'wood', { tiling: 4 })
      const dispose = vi.spyOn(own, 'dispose')

      lib.release(mesh)

      expect(dispose).toHaveBeenCalled()
      expect(mesh.material).toBe((await lib.load('wood')).material)
      expect(lib.parametersOf(mesh)).toEqual({})
    })
  })
})
