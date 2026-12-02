import { compileMaterialGraph } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import { registerBuiltinNodes } from '@mavonengine/core/Graph/Nodes/builtin'
import { analyzeGraph } from '@mavonengine/core/Graph/validate'
import { Texture } from 'three'
import { beforeAll, describe, expect, it } from 'vitest'
import { importedAssets, importedResources, textureGraph, textureResource } from '../src/shared'

beforeAll(() => {
  registerBuiltinNodes()
})

describe('textureGraph', () => {
  it('wires every map into the output without issues', () => {
    const graph = textureGraph('rock_wall', ['diff', 'nor', 'arm', 'disp'])
    expect(analyzeGraph(graph).issues).toEqual([])

    const into = (port: string) => graph.edges.find(edge => edge.to.node === 'output' && edge.to.port === port)?.from
    expect(into('color')).toEqual({ node: 'diff_1', port: 'rgb' })
    expect(into('ao')).toEqual({ node: 'armSplit_1', port: 'x' })
    expect(into('roughness')).toEqual({ node: 'armSplit_1', port: 'y' })
    expect(into('metalness')).toEqual({ node: 'armSplit_1', port: 'z' })
    expect(into('normal')).toEqual({ node: 'normalMap_1', port: 'normal' })
    expect(into('positionOffset')).toEqual({ node: 'dispOffset_1', port: 'result' })
    expect(graph.nodes.find(node => node.id === 'diff_1')?.values?.texture).toBe(textureResource('rock_wall', 'diff'))
    expect(graph.parameters).toEqual([
      { name: 'tiling', type: 'float', default: 1 },
      {
        name: 'displacement',
        type: 'float',
        default: 0,
        min: 0,
        max: 1,
      },
    ])
  })

  it('leaves out the maps an asset lacks', () => {
    const graph = textureGraph('plain', ['diff'])
    expect(analyzeGraph(graph).issues).toEqual([])
    expect(graph.nodes.map(node => node.id)).not.toContain('normalMap_1')
    expect(graph.edges.some(edge => edge.to.port === 'roughness')).toBe(false)
    expect(graph.edges.some(edge => edge.to.port === 'positionOffset')).toBe(false)
    expect(graph.parameters.map(parameter => parameter.name)).toEqual(['tiling'])
  })

  it('compiles to a material using the imported textures', () => {
    const textures = new Map(['diff', 'nor', 'arm', 'disp'].map(map => [
      `polyhaven_rock_wall_${map}`,
      new Texture(),
    ]))
    const compiled = compileMaterialGraph(textureGraph('rock_wall', ['diff', 'nor', 'arm', 'disp']), {
      textures: name => textures.get(name),
    })
    expect(compiled.material.colorNode).toBeTruthy()
    expect(compiled.material.normalNode).toBeTruthy()
    expect(compiled.material.roughnessNode).toBeTruthy()
    expect(compiled.material.aoNode).toBeTruthy()
    expect(compiled.material.positionNode).toBeTruthy()
    expect(compiled.parameters.displacement.value).toBe(0)
  })
})

describe('imported assets', () => {
  it('become the game\'s resources, at the plugin\'s asset URL or, from before, in the public directory', () => {
    const imported = importedAssets({
      imported: [
        {
          id: 'rock_wall',
          kind: 'textures',
          name: 'Rock Wall',
          resolution: '1k',
          files: { diff: '/polyhaven/rock_wall/d.jpg', nor: '/polyhaven/rock_wall/n.jpg' },
        },
        {
          id: 'crate',
          kind: 'models',
          name: 'Crate',
          resolution: '2k',
          files: { gltf: 'crate/crate_2k.gltf' },
        },
        {
          id: 'sky',
          kind: 'hdris',
          name: 'Sky',
          resolution: '1k',
          files: { hdr: 'sky/sky_1k.hdr' },
        },
        {
          id: '../evil',
          kind: 'textures',
          name: 'x',
          resolution: '1k',
          files: {},
        },
        'nonsense',
      ],
    })
    expect(importedResources(imported, path => `/plugins/@mavonengine/polyhaven/${path}`)).toEqual([
      { name: 'polyhaven_rock_wall_diff', type: 'texture', path: '/polyhaven/rock_wall/d.jpg' },
      { name: 'polyhaven_rock_wall_nor', type: 'texture', path: '/polyhaven/rock_wall/n.jpg' },
      { name: 'polyhaven_crate', type: 'gltfModel', path: '/plugins/@mavonengine/polyhaven/crate/crate_2k.gltf' },
      { name: 'polyhaven_sky', type: 'hdrTexture', path: '/plugins/@mavonengine/polyhaven/sky/sky_1k.hdr' },
    ])
  })
})
