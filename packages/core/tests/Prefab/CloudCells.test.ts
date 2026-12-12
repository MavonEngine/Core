import type { CloudCellMap } from '../../src/Prefab/Sky/cloudCells'
import { Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { cloudCellMap, cloudCellsAt, sampleCells } from '../../src/Prefab/Sky/cloudCells'
import { cloudDensityAt, cloudSlab } from '../../src/Prefab/Sky/cloudNoise'
import { skyState } from '../../src/Prefab/Sky/skyState'

const clear = {
  mode: 'volumetric' as const,
  base: 1000,
  top: 2000,
  coverage: 0,
  variation: 0,
}
const still = new Vector3()

describe('cloud cells', () => {
  const cell = {
    x: 5000,
    z: -3000,
    radius: 800,
    strength: 0.9,
  }
  const map = cloudCellMap([
    cell,
    {
      x: 9000,
      z: 1000,
      radius: 400,
      strength: 0.5,
    },
  ])!

  it('bring their coverage at their middle, none past their edge or off the map', () => {
    expect(cloudCellsAt(map, cell.x, cell.z)).toBeCloseTo(0.9, 1)
    expect(cloudCellsAt(map, cell.x + 900, cell.z)).toBe(0)
    expect(cloudCellsAt(map, -50000, 0)).toBe(0)
    expect(cloudCellsAt(undefined, cell.x, cell.z)).toBe(0)
  })

  it('make none from no cells, or cells with no strength', () => {
    expect(cloudCellMap([])).toBeUndefined()
    expect(cloudCellMap([
      { ...cell, strength: 0 },
    ])).toBeUndefined()
  })

  it('make clouds under a clear layer where they are, and only there', () => {
    // the most density over a patch of the cell, at mid-layer
    const most = (x: number, z: number, cells: CloudCellMap | undefined) => {
      let m = 0
      for (let i = -4; i <= 4; i++) {
        for (let j = -4; j <= 4; j++)
          m = Math.max(m, cloudDensityAt(new Vector3(x + i * 60, 1350, z + j * 60), clear, still, 0, cells))
      }
      return m
    }
    expect(most(cell.x, cell.z, map)).toBeGreaterThan(0.3)
    expect(most(cell.x, cell.z, undefined)).toBe(0)
    expect(most(cell.x + 3000, cell.z, map)).toBe(0)
  })

  it('stay put as the wind carries the layer', () => {
    const blown = new Vector3(2500, 0, 0)
    const inCell = (offset: Vector3) => {
      let m = 0
      for (let i = -4; i <= 4; i++) {
        for (let j = -4; j <= 4; j++)
          m = Math.max(m, cloudDensityAt(new Vector3(cell.x + i * 60, 1350, cell.z + j * 60), clear, offset, 0, map))
      }
      return m
    }
    expect(inCell(blown)).toBeGreaterThan(0.3)
  })

  it('are game state on skyState, gone with a reset', () => {
    const before = skyState.cloudCellsVersion
    skyState.useCloudCells([cell])
    expect(skyState.cloudCellsVersion).toBe(before + 1)
    expect(cloudCellsAt(skyState.cloudCells, cell.x, cell.z)).toBeCloseTo(0.9, 1)
    skyState.reset()
    expect(skyState.cloudCells).toBeUndefined()
  })

  it('stand on their own base and reach their own top, over the layer', () => {
    const tower = {
      x: 0,
      z: 0,
      radius: 800,
      strength: 0.9,
      base: 1400,
      top: 4200,
    }
    const low = {
      x: 4000,
      z: 0,
      radius: 600,
      strength: 0.9,
      base: 900,
      top: 1600,
    }
    const towers = cloudCellMap([tower, low])!
    const s = sampleCells(towers, 0, 0)
    expect(s.base).toBeGreaterThan(1380)
    expect(s.base).toBeLessThan(1420)
    expect(s.top).toBeGreaterThan(4150)
    expect(sampleCells(towers, low.x, 0).top).toBeLessThan(1650)
    // the most density in a patch at height y
    const most = (x: number, y: number) => {
      let m = 0
      for (let i = -4; i <= 4; i++) {
        for (let j = -4; j <= 4; j++)
          m = Math.max(m, cloudDensityAt(new Vector3(x + i * 60, y, j * 60), clear, still, 0, towers))
      }
      return m
    }
    // the tower: cloud above the layer's top (2000), none under its own base
    expect(most(0, 2600)).toBeGreaterThan(0.2)
    expect(most(0, 1200)).toBe(0)
    // the low one: cloud under the layer's base (1000 to 2000)... none over its own top
    expect(most(low.x, 1150)).toBeGreaterThan(0.2)
    expect(most(low.x, 1800)).toBe(0)
    // the slab the march and the shadows cover reaches them, in whole 500 m steps (it holds still as they grow a little)
    expect(cloudSlab(clear, towers)).toEqual({ bottom: 500, top: 4500 })
  })

  it('keeps its texels still when the cells hardly move, so their edges don\'t jump', () => {
    const cells = [
      { x: 0, z: 0, radius: 400, strength: 1 },
      {
        x: 9000,
        z: 7000,
        radius: 600,
        strength: 1,
      },
    ]
    const a = cloudCellMap(cells)!
    // a few seconds on: one a little wider, the other moved a little
    const b = cloudCellMap([
      { ...cells[0], radius: 430 },
      { ...cells[1], x: 9040 },
    ])!
    expect(b.extent).toBe(a.extent)
    expect(b.x0).toBe(a.x0)
    expect(b.z0).toBe(a.z0)
    // a cell that stayed is drawn the same, texel for texel
    expect(sampleCells(b, 0, 0).coverage).toBe(sampleCells(a, 0, 0).coverage)
    // and every cell still fits, a texel of nothing round the edge
    const texel = a.extent / 128
    expect(a.x0).toBeLessThanOrEqual(-400 - texel)
    expect(a.x0 + a.extent).toBeGreaterThanOrEqual(9600 + texel)
  })
})
