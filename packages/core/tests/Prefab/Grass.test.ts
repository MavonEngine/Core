import type { BrushContext, BrushHit } from '../../src/Brushes/BrushRegistry'
import type { GrassType } from '../../src/Prefab/Grass/grassData'
import type { VegetationLayer } from '../../src/Prefab/vegetation'
import type GameScene from '../../src/Scene/GameScene'
import { Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { vegetationBrushes } from '../../src/Brushes/vegetationBrushes'
import { buildBladeChunk, CHUNK_SIZE, nearestClump } from '../../src/Prefab/Grass/grassBlades'
import { DensityMap, GRASS_DEFAULTS, GRASS_TYPE_DEFAULTS, grassPropsFrom, TypeMap } from '../../src/Prefab/Grass/grassData'
import { flowerGeometry, spikeGeometry } from '../../src/Prefab/Grass/grassGeometry'
import { registerVegetation } from '../../src/Prefab/vegetation'

describe('densityMap', () => {
  it('paints a soft disc and erases it again', () => {
    const map = new DensityMap(64, 32)
    const area = map.paint(0, 0, 4, 1, 0.5, false)!
    expect(map.sample(0, 0)).toBeCloseTo(1, 2)
    expect(map.sample(3.8, 0)).toBeLessThan(0.3)
    expect(map.sample(10, 10)).toBe(0)
    expect(area[0]).toBeLessThanOrEqual(-4)
    expect(area[2]).toBeGreaterThanOrEqual(4)
    map.paint(0, 0, 4, 1, 0, true)
    expect(map.sample(0, 0)).toBe(0)
  })

  it('saves nothing while empty, and comes back from what it saved', () => {
    const props = grassPropsFrom({ size: 20, cellSize: 0.5 })
    const map = DensityMap.fromProps(props)
    expect(map.encode()).toBeUndefined()
    map.paint(2, -3, 3, 0.7, 0.3, false)
    const back = DensityMap.fromProps({
      ...props,
      density: map.encode(),
    })
    expect(back.data).toEqual(map.data)
  })

  it('ignores a broken map and keeps sizes sensible', () => {
    expect(DensityMap.fromProps(grassPropsFrom({ density: 'not base64 zlib' })).data.every(v => v === 0)).toBe(true)
    const props = grassPropsFrom({
      size: -5,
      height: [2, 0.5],
      bladesPerSquareMeter: 1e9,
    })
    expect(props.size).toBe(1)
    // A layer saved before types: its blades' settings are its one type
    expect(props.types).toHaveLength(1)
    expect(props.types[0]!.height).toEqual([0.5, 2])
    expect(props.bladesPerSquareMeter).toBe(1000)
  })
})

describe('buildBladeChunk', () => {
  const props = {
    ...structuredClone(GRASS_DEFAULTS),
    size: 32,
  }
  const clumpSize = GRASS_TYPE_DEFAULTS.clumpSize
  /** The layer with its one type changed */
  const withType = (type: Partial<GrassType>) => ({
    ...props,
    types: [
      {
        ...GRASS_TYPE_DEFAULTS,
        ...type,
      },
    ],
  })

  it('grows as thick as the density, the same every time', () => {
    const full = new DensityMap(64, 32)
    full.data.fill(255)
    const half = new DensityMap(64, 32)
    half.data.fill(128)
    const a = buildBladeChunk(full, props, 0, 0, { x: 0, y: 0, z: 0 })
    const b = buildBladeChunk(half, props, 0, 0, { x: 0, y: 0, z: 0 })
    expect(a.count).toBeCloseTo(props.bladesPerSquareMeter * CHUNK_SIZE * CHUNK_SIZE, -2)
    expect(b.count / a.count).toBeGreaterThan(0.4)
    expect(b.count / a.count).toBeLessThan(0.6)
    expect(buildBladeChunk(full, props, 0, 0, { x: 0, y: 0, z: 0 }).offsets).toEqual(a.offsets)
    expect(buildBladeChunk(new DensityMap(64, 32), props, 0, 0, { x: 0, y: 0, z: 0 }).count).toBe(0)
  })

  it('stands on the ground, at the layer\'s height without one, and not where the ground says nothing grows', () => {
    const map = new DensityMap(64, 32)
    map.data.fill(255)
    const origin = { x: 100, y: 5, z: -50 }
    const onGround = buildBladeChunk(map, props, 1, 1, origin, (x, z) => x * 0.1 + z)
    for (let i = 0; i < onGround.count; i += 97) {
      const [x, y, z] = [onGround.offsets[i * 3]!, onGround.offsets[i * 3 + 1]!, onGround.offsets[i * 3 + 2]!]
      expect(y).toBeCloseTo(x * 0.1 + z, 3)
      // In chunk (1, 1) of a 32 m layer around the origin (or drawn a little over its edge, into a clump)
      expect(x).toBeGreaterThanOrEqual(99.8)
      expect(z).toBeGreaterThanOrEqual(-50.2)
    }
    const flat = buildBladeChunk(map, props, 0, 0, origin, () => undefined)
    expect(flat.offsets[1]).toBe(5)
    expect(buildBladeChunk(map, props, 0, 0, origin, () => null).count).toBe(0)
  })

  it('grows in clumps: blades of one share a shade and a way, and lean out from its middle', () => {
    const map = new DensityMap(64, 32)
    map.data.fill(255)
    const origin = { x: 0, y: 0, z: 0 }
    const clumped = buildBladeChunk(map, withType({ clumping: 1 }), 0, 0, origin)
    // Blades grouped by their clump
    const groups = new Map<string, number[]>()
    for (let i = 0; i < clumped.count; i++) {
      const c = nearestClump(clumped.offsets[i * 3]!, clumped.offsets[i * 3 + 2]!, clumpSize, props.seed)
      const key = `${c.ix},${c.iz}`
      groups.set(key, [
        ...groups.get(key) ?? [],
        i,
      ])
    }
    let spreadInClumps = 0
    let leaningOut = 0
    let leaning = 0
    for (const blades of groups.values()) {
      const shades = blades.map(i => clumped.clumps[i * 4 + 2]!)
      spreadInClumps += Math.max(...shades) - Math.min(...shades)
      const c = nearestClump(clumped.offsets[blades[0]! * 3]!, clumped.offsets[blades[0]! * 3 + 2]!, clumpSize, props.seed)
      for (const i of blades) {
        const dx = clumped.offsets[i * 3]! - c.x
        const dz = clumped.offsets[i * 3 + 2]! - c.z
        if (Math.hypot(dx, dz) < clumpSize * 0.2)
          continue
        leaning++
        if (dx * clumped.clumps[i * 4]! + dz * clumped.clumps[i * 4 + 1]! > 0)
          leaningOut++
      }
    }
    // Each blade's own shade is anywhere in 0 – 1: in a clump only a fifth of that is its own
    expect(spreadInClumps / groups.size).toBeLessThan(0.25)
    expect(leaningOut / leaning).toBeGreaterThan(0.95)

    // Without clumping, each its own: its shade is its own random
    const loose = buildBladeChunk(map, withType({ clumping: 0 }), 0, 0, origin)
    for (let i = 0; i < loose.count; i += 37)
      expect(loose.clumps[i * 4 + 2]).toBe(loose.params[i * 4 + 3])
  })

  it('has the same clumps on both sides of a chunk\'s edge and in another layer', () => {
    const a = nearestClump(15.99, 3, 0.8, 1)
    const b = nearestClump(16.01, 3, 0.8, 1)
    expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeLessThan(1e-9)
    expect(nearestClump(16.01, 3, 0.8, 2)).not.toEqual(b)
  })

  it('grows each type where the type map says, as that type, mixing them only over their edge', () => {
    const map = new DensityMap(64, 32)
    map.data.fill(255)
    const types = new TypeMap(64, 32)
    // The second type over the chunk's right half (local x > -8 in chunk (0, 0), which runs -16 – 0)
    for (let row = 0; row < 64; row++) {
      for (let col = 16; col < 64; col++)
        types.data[row * 64 + col] = 1
    }
    const layer = {
      ...props,
      types: [
        {
          ...GRASS_TYPE_DEFAULTS,
          name: 'lawn',
          height: [0.1, 0.1] as [number, number],
        },
        {
          ...GRASS_TYPE_DEFAULTS,
          name: 'prairie',
          height: [2, 2] as [number, number],
          density: 0.5,
        },
      ],
    }
    const blades = buildBladeChunk(map, layer, 0, 0, { x: 0, y: 0, z: 0 }, undefined, types)
    let left = 0
    let right = 0
    for (let i = 0; i < blades.count; i++) {
      const x = blades.offsets[i * 3]!
      const type = blades.clumps[i * 4 + 3]!
      // Its height is its type's (as thick as the density, full here)
      expect(blades.params[i * 4 + 1]).toBeCloseTo(type === 1
        ? 2
        : 0.1, 5)
      // Away from the edge, only the type painted there
      if (x < -9)
        expect(type).toBe(0)
      if (x > -7)
        expect(type).toBe(1)
      if (x < -9)
        left++
      if (x > -7)
        right++
    }
    // The prairie half grows half as thick: its density share. The halves are 7 and 7 m wide
    expect(right / left).toBeGreaterThan(0.4)
    expect(right / left).toBeLessThan(0.6)
  })
})

describe('heads', () => {
  const props = {
    ...structuredClone(GRASS_DEFAULTS),
    size: 32,
  }
  const map = new DensityMap(64, 32)
  map.data.fill(255)
  const build = (type: Partial<GrassType>) => buildBladeChunk(map, {
    ...props,
    types: [
      {
        ...GRASS_TYPE_DEFAULTS,
        clumping: 0,
        ...type,
      },
    ],
  }, 0, 0, { x: 0, y: 0, z: 0 })

  it('puts heads on the share of blades its type says, of its shape, on thin stems bowed over', () => {
    const bare = build({ seedHeads: 0 })
    expect(bare.spikes.length + bare.flowers.length).toBe(0)

    const spiked = build({ seedHeads: 0.3, headDroop: 1 })
    expect(spiked.flowers.length).toBe(0)
    expect(spiked.spikes.length / spiked.count).toBeGreaterThan(0.25)
    expect(spiked.spikes.length / spiked.count).toBeLessThan(0.35)
    // The same blades as without heads, but those with one thinner and leaning further
    expect(spiked.offsets).toEqual(bare.offsets)
    for (const i of spiked.spikes.subarray(0, 50)) {
      expect(spiked.params[i * 4 + 2]).toBeLessThan(bare.params[i * 4 + 2]!)
      expect(Math.hypot(spiked.clumps[i * 4]!, spiked.clumps[i * 4 + 1]!)).toBeGreaterThan(Math.hypot(bare.clumps[i * 4]!, bare.clumps[i * 4 + 1]!))
    }

    const flowered = build({ seedHeads: 0.3, headShape: 'flower' })
    expect(flowered.spikes.length).toBe(0)
    expect(Array.from(flowered.flowers)).toEqual(Array.from(spiked.spikes))
  })

  it('builds heads whose triangles stay within their points', () => {
    for (const geometry of [
      spikeGeometry(4),
      flowerGeometry(8),
    ]) {
      const points = geometry.getAttribute('position').count
      const index = Array.from(geometry.index!.array)
      expect(index.length % 3).toBe(0)
      expect(Math.max(...index)).toBeLessThan(points)
      expect(geometry.getAttribute('uv').count).toBe(points)
    }
  })
})

describe('typeMap', () => {
  it('paints a type with a ragged edge, saves it and comes back', () => {
    const types = new TypeMap(64, 32)
    expect(types.encode()).toBeUndefined()
    types.paint(0, 0, 6, 2, 0.5)
    expect(types.sample(0, 0)).toBe(2)
    expect(types.sample(10, 10)).toBe(0)
    // Over the outer half of the radius, some cells take it and some don't
    let taken = 0
    let ring = 0
    for (let a = 0; a < 64; a++) {
      const x = Math.cos(a / 64 * Math.PI * 2) * 4.5
      const z = Math.sin(a / 64 * Math.PI * 2) * 4.5
      ring++
      if (types.sample(x, z) === 2)
        taken++
    }
    expect(taken).toBeGreaterThan(ring * 0.1)
    expect(taken).toBeLessThan(ring * 0.9)
    const back = TypeMap.fromProps({
      size: 32,
      cellSize: 0.5,
      typeMap: types.encode(),
    })
    expect(back.data).toEqual(types.data)
  })

  it('reads a layer\'s types, at most sixteen, sensible where they say nonsense', () => {
    const props = grassPropsFrom({
      types: [
        {
          name: 'lawn',
          height: [0.08, 0.04],
          clumping: 7,
        },
        'not a type',
        ...Array.from({ length: 20 }, (_, i) => ({ name: `t${i}` })),
      ],
    })
    expect(props.types).toHaveLength(16)
    expect(props.types[0]!.name).toBe('lawn')
    expect(props.types[0]!.height).toEqual([0.04, 0.08])
    expect(props.types[0]!.clumping).toBe(1)
    expect(props.types[1]!.width).toBe(GRASS_TYPE_DEFAULTS.width)
  })
})

/** A layer over a square, as the brush sees it */
function fakeLayer(id: string, centre: Vector3, size: number): VegetationLayer & { map: DensityMap } {
  const map = new DensityMap(32, size)
  return {
    id,
    map,
    covers: p => Math.abs(p.x - centre.x) <= size / 2 && Math.abs(p.z - centre.z) <= size / 2,
    paint: (c, radius, strength, falloff, erase) => void map.paint(c.x - centre.x, c.z - centre.z, radius, strength, falloff, erase),
    snapshot: () => map.data.slice(),
    restore: s => map.data.set(s as Uint8Array),
  }
}

describe('the Vegetation brushes', () => {
  const layers: ReturnType<typeof fakeLayer>[] = []
  const removed: string[] = []
  const scene = {
    get: (id: string) => {
      const layer = layers.find(l => l.id === id)
      return layer && {
        object: layer,
        data: {
          id,
          type: 'prefab:Test',
          transform: {
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
          },
        },
      }
    },
    remove: (id: string) => {
      removed.push(id)
      layers.splice(layers.findIndex(l => l.id === id), 1)
    },
    create: () => undefined,
  } as unknown as GameScene
  registerVegetation({
    name: 'Test',
    layers: () => layers,
    create: (_scene, hit) => {
      const layer = fakeLayer(`made_${layers.length}`, hit.point.clone(), 20)
      layers.push(layer)
      return layer
    },
  })
  const [paint, erase] = vegetationBrushes()
  const context = (invert = false) => ({
    scene,
    settings: { radius: 3, strength: 1, falloff: 0.3 },
    options: { kind: 'Test' },
    invert,
    logger: {
      warn: () => {},
    },
  }) as unknown as BrushContext
  const hit = (x: number, z: number): BrushHit => ({
    point: new Vector3(x, 0, z),
    normal: new Vector3(0, 1, 0),
  })

  it('makes a layer where there is none, paints it, and takes it out again on undo', () => {
    const stroke = paint!.begin(hit(50, 50), context())!
    for (let i = 0; i < 6; i++)
      stroke.stamp(hit(50, 50), context())
    const undo = stroke.end(context())!
    expect(layers).toHaveLength(1)
    expect(layers[0]!.map.sample(0, 0)).toBeGreaterThan(0.8)
    undo.undo()
    expect(removed).toEqual(['made_0'])
    expect(layers).toHaveLength(0)
  })

  it('erases without making a layer, and undoes and redoes the density', () => {
    layers.push(fakeLayer('field', new Vector3(), 40))
    layers[0]!.map.data.fill(255)
    expect(erase!.begin(hit(500, 500), context())?.end(context())).toBeUndefined()
    expect(layers).toHaveLength(1)

    const stroke = erase!.begin(hit(0, 0), context())!
    for (let i = 0; i < 8; i++)
      stroke.stamp(hit(0, 0), context())
    const undo = stroke.end(context())!
    const erased = layers[0]!.map.sample(0, 0)
    expect(erased).toBeLessThan(0.1)
    undo.undo()
    expect(layers[0]!.map.sample(0, 0)).toBe(1)
    undo.redo()
    expect(layers[0]!.map.sample(0, 0)).toBeCloseTo(erased, 5)
  })
})
