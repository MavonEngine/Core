import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BoxGeometry, Group, Matrix4, Mesh, Vector3 } from 'three'
import { afterEach, describe, expect, it } from 'vitest'
import { buildFoliageChunk, entrySalt, foliagePropsFrom } from '../../src/Prefab/Foliage/foliageData'
import { modelPieces } from '../../src/Prefab/Foliage/modelPieces'
import { defaultVegetationEntry, parseVegetationGroup, vegetationEntryFrom } from '../../src/Prefab/Foliage/vegetationGroupData'
import { deleteVegetationFile, readVegetationGroups, writeVegetationFile } from '../../src/Prefab/Foliage/vegetationGroupFiles'
import { DensityMap } from '../../src/Prefab/Grass/grassData'
import { getVegetation, getVegetationKinds, registerVegetation, subscribeVegetation, unregisterVegetation } from '../../src/Prefab/vegetation'

function fullMap(size = 64): DensityMap {
  const map = new DensityMap(32, size)
  map.data.fill(255)
  return map
}

describe('vegetation groups', () => {
  it('parses entries with defaults, clamped, dropping those without a model', () => {
    const group = parseVegetationGroup({
      entries: [
        {
          model: 'fern',
          countPer100m2: -4,
          scale: [2, 1],
          wind: 9,
          slope: [50, 10],
        },
        { countPer100m2: 3 },
        'nope',
      ],
    }, 'meadow')
    expect(group.name).toBe('meadow')
    expect(group.entries).toHaveLength(1)
    expect(group.entries[0]).toMatchObject({
      model: 'fern',
      countPer100m2: 0,
      scale: [1, 2],
      wind: 3,
      slope: [10, 50],
    })
    expect(group.entries[0].castShadow).toBe(true)
    expect(() => parseVegetationGroup({ kind: 'scatter' }, 'x')).toThrow()
    expect(() => parseVegetationGroup({})).toThrow()
  })

  it('keeps the near distance within the far one', () => {
    expect(vegetationEntryFrom({ model: 'a', lodDistance: 500, maxDistance: 100 })).toMatchObject({ lodDistance: 100, maxDistance: 100 })
  })

  it('reads, writes and deletes the project\'s files', () => {
    const root = mkdtempSync(join(tmpdir(), 'veg-'))
    try {
      writeVegetationFile(root, 'meadow', {
        entries: [
          defaultVegetationEntry('grass_bermuda_01'),
        ],
      })
      const saved = JSON.parse(readFileSync(join(root, 'vegetation', 'meadow.vegetation.json'), 'utf8'))
      expect(saved).toMatchObject({
        kind: 'vegetation',
        name: 'meadow',
        entries: [
          { model: 'grass_bermuda_01' },
        ],
      })
      expect(readVegetationGroups(root).map(g => g.name)).toEqual(['meadow'])
      expect(() => writeVegetationFile(root, '../evil', {})).toThrow()
      deleteVegetationFile(root, 'meadow')
      expect(readVegetationGroups(root)).toEqual([])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('foliage', () => {
  const props = { size: 64, seed: 1 }
  const origin = { x: 0, y: 0, z: 0 }

  it('grows as many as the entry asks where the density is full, the same every time', () => {
    const entry = {
      ...defaultVegetationEntry('tree'),
      countPer100m2: 10,
    }
    const a = buildFoliageChunk(fullMap(), props, entry, entrySalt('tree'), 0, 0, origin)
    const b = buildFoliageChunk(fullMap(), props, entry, entrySalt('tree'), 0, 0, origin)
    // 32 × 32 m at 10 per 100 m², nearly all kept at full density
    expect(a.count).toBeGreaterThan(95)
    expect(a.count).toBeLessThanOrEqual(102)
    expect([...a.matrices]).toEqual([...b.matrices])
    // Another model falls elsewhere
    const other = buildFoliageChunk(fullMap(), props, entry, entrySalt('fern'), 0, 0, origin)
    expect([
      ...other.matrices.subarray(0, 16),
    ]).not.toEqual([
      ...a.matrices.subarray(0, 16),
    ])
  })

  it('grows nothing where nothing is painted', () => {
    const entry = defaultVegetationEntry('tree')
    expect(buildFoliageChunk(new DensityMap(32, 64), props, entry, 1, 0, 0, origin).count).toBe(0)
  })

  it('stands on the ground, sunk in, within its scale, and not on ground too steep', () => {
    const entry = {
      ...defaultVegetationEntry('tree'),
      countPer100m2: 5,
      scale: [2, 2] as [number, number],
      sink: 0.5,
      alignToNormal: 0,
    }
    const chunk = buildFoliageChunk(fullMap(), props, entry, 1, 0, 0, origin, () => 7)
    const m = new Matrix4().fromArray(chunk.matrices, 0)
    const position = new Vector3().setFromMatrixPosition(m)
    const scale = new Vector3().setFromMatrixScale(m)
    expect(position.y).toBeCloseTo(6.5)
    // Thinner density makes it smaller: full here
    expect(scale.x).toBeCloseTo(2)

    // A 45° slope everywhere: kept under 50°, dropped under 30°
    const steep = (x: number) => x
    expect(buildFoliageChunk(fullMap(), props, {
      ...entry,
      slope: [0, 50],
    }, 1, 0, 0, origin, steep).count).toBeGreaterThan(0)
    expect(buildFoliageChunk(fullMap(), props, {
      ...entry,
      slope: [0, 30],
    }, 1, 0, 0, origin, steep).count).toBe(0)
    // Under water (null): nothing
    expect(buildFoliageChunk(fullMap(), props, entry, 1, 0, 0, origin, () => null).count).toBe(0)
  })

  it('reads its props, entries copied from its group', () => {
    const p = foliagePropsFrom({
      group: 'meadow',
      entries: [
        { model: 'fern' },
      ],
      size: 99999,
      density: 'abc',
    })
    expect(p).toMatchObject({ group: 'meadow', size: 4096, density: 'abc' })
    expect(p.entries[0].model).toBe('fern')
  })
})

describe('model pieces', () => {
  const mesh = () => new Mesh(new BoxGeometry())

  it('finds the pieces side by side under the root, through single wrappers', () => {
    const pack = new Group()
    const wrapper = new Group()
    pack.add(wrapper)
    const clump = new Group()
    clump.add(mesh(), mesh())
    wrapper.add(mesh(), clump, mesh(), new Group())
    // The empty group isn't a piece; a clump of two meshes is one
    expect(modelPieces(pack)).toHaveLength(3)
  })

  it('has none to split for a model of one piece', () => {
    const single = new Group()
    single.add(mesh())
    expect(modelPieces(single)).toEqual([])
    expect(modelPieces(mesh())).toEqual([])
  })

  it('keeps an entry whole unless it says split', () => {
    expect(vegetationEntryFrom({ model: 'a' })!.split).toBe(false)
    expect(vegetationEntryFrom({ model: 'a', split: true })!.split).toBe(true)
    expect(defaultVegetationEntry('a', true).split).toBe(true)
  })
})

describe('vegetation kinds', () => {
  afterEach(() => unregisterVegetation('test'))

  it('tells when kinds come and go', () => {
    let calls = 0
    const off = subscribeVegetation(() => calls++)
    registerVegetation({
      name: 'test',
      layers: () => [],
      create: () => undefined,
    })
    expect(getVegetation('test')).toBeDefined()
    unregisterVegetation('test')
    expect(getVegetationKinds().some(k => k.name === 'test')).toBe(false)
    off()
    registerVegetation({
      name: 'test',
      layers: () => [],
      create: () => undefined,
    })
    expect(calls).toBe(2)
  })
})
