import type Terrain from '../../src/Terrain/Terrain'
import { Object3D } from 'three'
import { describe, expect, it } from 'vitest'
import { GroundSampler } from '../../src/Terrain/ground'

/** A square of ground `size` a side at world `x`, sloping up along x from `base` at its middle */
function slope(x: number, size: number, base: number) {
  const instance = new Object3D()
  instance.position.set(x, 0, 0)
  return {
    instance,
    heightmap: {
      size,
      resolution: 2,
      sample: (lx: number) => base + lx,
    },
  } as unknown as Terrain
}

describe('groundSampler', () => {
  it('gives the height of the terrain under a point', () => {
    const ground = new GroundSampler([
      slope(100, 40, 5),
    ])
    expect(ground.heightAt(110, 0)).toBeCloseTo(15)
  })

  it('stands a point just off a terrain\'s edge at the edge\'s height', () => {
    const ground = new GroundSampler([
      slope(100, 40, 5),
    ])
    expect(ground.heightAt(120.2, 0)).toBeCloseTo(25)
    expect(ground.heightAt(100, -20.5)).toBeCloseTo(5)
  })

  it('has no ground far off every terrain', () => {
    const ground = new GroundSampler([
      slope(100, 40, 5),
    ])
    expect(ground.heightAt(122, 0)).toBeUndefined()
  })

  it('takes the terrain a point is on over one it\'s only beside', () => {
    const ground = new GroundSampler([
      slope(100, 40, 50),
      slope(140, 40, 5),
    ])
    expect(ground.heightAt(120.2, 0)).toBeCloseTo(5 - 19.8)
  })
})
