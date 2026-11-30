import type { MaterialMap } from '../src/shared'
import { compileMaterialGraph } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import { registerBuiltinNodes } from '@mavonengine/core/Graph/Nodes/builtin'
import { analyzeGraph } from '@mavonengine/core/Graph/validate'
import { Texture } from 'three'
import { beforeAll, describe, expect, it } from 'vitest'
import { importedAssets, importedResources, MATERIAL_MAPS, materialGraph, textureResource } from '../src/shared'

const ALL = Object.keys(MATERIAL_MAPS) as MaterialMap[]

beforeAll(() => {
  registerBuiltinNodes()
})

describe('materialGraph', () => {
  it('wires every map into the output without issues', () => {
    const graph = materialGraph('Concrete049', ALL)
    expect(analyzeGraph(graph).issues).toEqual([])

    const into = (port: string) => graph.edges.filter(edge => edge.to.node === 'output' && edge.to.port === port).map(edge => edge.from)
    expect(into('color')).toEqual([
      { node: 'color_1', port: 'rgb' },
    ])
    expect(into('roughness')).toEqual([
      { node: 'roughnessSplit_1', port: 'x' },
    ])
    expect(into('metalness')).toEqual([
      { node: 'metalnessSplit_1', port: 'x' },
    ])
    expect(into('ao')).toEqual([
      { node: 'aoSplit_1', port: 'x' },
    ])
    expect(into('opacity')).toEqual([
      { node: 'opacitySplit_1', port: 'x' },
    ])
    expect(into('emissive')).toEqual([
      { node: 'emission_1', port: 'rgb' },
    ])
    expect(into('normal')).toEqual([
      { node: 'normalMap_1', port: 'normal' },
    ])
    // The height goes through the displacement multiplies, not straight in
    expect(into('positionOffset')).toEqual([
      { node: 'dispOffset_1', port: 'result' },
    ])
    expect(graph.nodes.find(node => node.id === 'color_1')?.values?.texture).toBe(textureResource('Concrete049', 'color'))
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

  it('leaves out the maps a material lacks', () => {
    const graph = materialGraph('Plain', ['color'])
    expect(analyzeGraph(graph).issues).toEqual([])
    expect(graph.nodes.map(node => node.id)).not.toContain('normalMap_1')
    expect(graph.edges.some(edge => edge.to.port === 'roughness')).toBe(false)
    expect(graph.edges.some(edge => edge.to.port === 'positionOffset')).toBe(false)
    expect(graph.parameters.map(parameter => parameter.name)).toEqual(['tiling'])
  })

  it('compiles to a material using the imported textures', () => {
    const textures = new Map(ALL.map(map => [
      textureResource('Concrete049', map),
      new Texture(),
    ]))
    const compiled = compileMaterialGraph(materialGraph('Concrete049', ALL), {
      textures: name => textures.get(name),
    })
    const { material } = compiled
    expect(material.colorNode).toBeTruthy()
    expect(material.normalNode).toBeTruthy()
    expect(material.roughnessNode).toBeTruthy()
    expect(material.metalnessNode).toBeTruthy()
    expect(material.aoNode).toBeTruthy()
    expect(material.opacityNode).toBeTruthy()
    expect(material.emissiveNode).toBeTruthy()
    expect(material.positionNode).toBeTruthy()
    expect(material.transparent).toBe(true)
    expect(compiled.parameters.displacement!.value).toBe(0)
  })
})

describe('imported assets', () => {
  it('become the game\'s resources', () => {
    const imported = importedAssets({
      imported: [
        {
          id: 'Concrete049',
          name: 'Concrete 049',
          resolution: '1K',
          graph: 'ambientcg_Concrete049',
          files: { color: '/ambientcg/Concrete049/c.jpg', normal: '/ambientcg/Concrete049/n.jpg' },
        },
        {
          id: 'EveningSky049',
          kind: 'hdris',
          name: 'Evening Sky',
          resolution: '1K',
          files: { hdr: 'EveningSky049/e.exr' },
        },
        {
          id: '../evil',
          name: 'x',
          resolution: '1K',
          graph: 'x',
          files: {},
        },
        'nonsense',
      ],
    })
    expect(importedResources(imported, path => `/plugins/@mavonengine/ambientcg/${path}`)).toEqual([
      { name: 'ambientcg_Concrete049_color', type: 'texture', path: '/ambientcg/Concrete049/c.jpg' },
      { name: 'ambientcg_Concrete049_normal', type: 'texture', path: '/ambientcg/Concrete049/n.jpg' },
      { name: 'ambientcg_EveningSky049', type: 'hdrTexture', path: '/plugins/@mavonengine/ambientcg/EveningSky049/e.exr' },
    ])
  })
})
