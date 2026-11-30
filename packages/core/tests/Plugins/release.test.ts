import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usedNames } from '../../src/Plugins/release'
import { installPlugin, tempProject, writeConfig, writeFile } from './fixtures'

let root: string

beforeEach(() => {
  root = tempProject()
  writeConfig(root, { plugins: {} })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function graph(name: string, values: Record<string, unknown>[]) {
  return JSON.stringify({
    version: 1,
    kind: 'material',
    name,
    nodes: values.map((v, i) => ({ id: `n${i}`, type: 'texture.sample', values: v })),
    edges: [],
    parameters: [],
  })
}

describe('usedNames', () => {
  it('collects what the scenes name, and what the graphs they name use, however deep', () => {
    writeFile(join(root, 'scenes', 'main.json'), JSON.stringify({
      version: 1,
      name: 'main',
      settings: {
        environment: { resource: 'sky' },
      },
      objects: [
        {
          id: 'tree',
          type: 'Model',
          props: { resource: 'oak' },
        },
        {
          id: 'floor',
          type: 'Primitive:Plane',
          props: { materialGraph: 'stone' },
        },
      ],
    }))
    writeFile(join(root, 'graphs', 'stone.graph.json'), graph('stone', [
      { texture: 'granite' },
      { graph: 'mossy' },
    ]))
    // Reached through stone only
    writeFile(join(root, 'graphs', 'mossy.graph.json'), graph('mossy', [
      { texture: 'moss' },
    ]))
    // Named by nothing
    writeFile(join(root, 'graphs', 'lava.graph.json'), graph('lava', [
      { texture: 'magma' },
    ]))

    const used = usedNames(root)
    for (const name of [
      'sky',
      'oak',
      'stone',
      'granite',
      'mossy',
      'moss',
    ])
      expect(used.has(name), name).toBe(true)
    expect(used.has('lava')).toBe(false)
    expect(used.has('magma')).toBe(false)
  })

  it('reaches the graphs plugins ship, by their package-qualified name', () => {
    installPlugin(root, 'forest', { target: 'client', client: './client.js' }, {
      'client.js': 'export default {}',
      'graphs/bark.graph.json': graph('bark', [
        { texture: 'forest_bark' },
      ]),
    })
    writeConfig(root, {
      plugins: { forest: {} },
    })
    writeFile(join(root, 'scenes', 'main.json'), JSON.stringify({
      version: 1,
      name: 'main',
      objects: [
        {
          id: 'a',
          type: 'Model',
          props: { materialGraph: 'forest/bark' },
        },
      ],
    }))

    expect(usedNames(root).has('forest_bark')).toBe(true)
  })

  it('is empty without scenes', () => {
    expect(usedNames(root).size).toBe(0)
  })
})
