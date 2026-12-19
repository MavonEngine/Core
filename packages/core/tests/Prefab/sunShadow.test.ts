import type { SunlightFactor } from '../../src/Prefab/Sky/sunShadow'
import { float } from 'three/tsl'
import { DirectionalLight } from 'three/webgpu'
import { describe, expect, it, vi } from 'vitest'
import { cascadeEnds, SunShadow } from '../../src/Prefab/Sky/sunShadow'

/** The ends of `count` cascades from `first` to `distance` (m) */
function ends(count: number, first: number, distance: number) {
  return cascadeEnds({ count, first, distance, margin: 0 })
}

describe('cascadeEnds', () => {
  it('spreads the cascades from the first out to the distance in equal ratios', () => {
    const e = ends(4, 30, 3000)
    expect(e.map(Math.round)).toEqual([30, 139, 646, 3000])
    expect(e[1] / e[0]).toBeCloseTo(e[2] / e[1])
    expect(e[2] / e[1]).toBeCloseTo(e[3] / e[2])
  })

  it('ends a single cascade at the distance', () => {
    expect(ends(1, 30, 3000)).toEqual([3000])
    expect(ends(0, 30, 3000)).toEqual([3000])
  })

  it('splits two cascades at the first and the distance', () => {
    const e = ends(2, 50, 2000)
    expect(e[0]).toBeCloseTo(50)
    expect(e[1]).toBeCloseTo(2000)
  })

  it('stays finite and in order when the first is zero or past the distance', () => {
    for (const first of [0, 5000]) {
      const e = ends(3, first, 3000)
      expect(e).toHaveLength(3)
      for (const end of e)
        expect(Number.isFinite(end)).toBe(true)
      for (let i = 1; i < e.length; i++)
        expect(e[i]).toBeGreaterThanOrEqual(e[i - 1])
    }
  })
})

describe('sunShadow with the clouds\' shade', () => {
  const shade: SunlightFactor = () => float(0.5)
  const shadowNode = (light: DirectionalLight) => (light.shadow as { shadowNode?: unknown }).shadowNode

  function setup() {
    const rebuild = vi.fn()
    return {
      rebuild,
      light: new DirectionalLight(),
      sun: new SunShadow(rebuild),
    }
  }

  it('puts a node on the light\'s shadow and has the materials rebuilt', () => {
    const { rebuild, light, sun } = setup()
    sun.setFactor(shade, light)
    expect(shadowNode(light)).toBeDefined()
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(sun.cascadeNode).toBeUndefined()
    expect(sun.shadows).toEqual([light.shadow])
  })

  it('does nothing when the factor is the same', () => {
    const { rebuild, light, sun } = setup()
    sun.setFactor(shade, light)
    const node = shadowNode(light)
    sun.setFactor(shade, light)
    expect(shadowNode(light)).toBe(node)
    expect(rebuild).toHaveBeenCalledTimes(1)
  })

  it('builds a new node when the factor changes', () => {
    const { rebuild, light, sun } = setup()
    sun.setFactor(shade, light)
    const node = shadowNode(light)
    sun.setFactor(() => float(0.25), light)
    expect(shadowNode(light)).toBeDefined()
    expect(shadowNode(light)).not.toBe(node)
    expect(rebuild).toHaveBeenCalledTimes(2)
  })

  it('takes the node off again with no factor, and on dispose', () => {
    for (const off of [
      (s: SunShadow, l: DirectionalLight) => s.setFactor(undefined, l),
      (s: SunShadow) => s.dispose(),
    ]) {
      const { rebuild, light, sun } = setup()
      sun.setFactor(shade, light)
      off(sun, light)
      expect(shadowNode(light)).toBeUndefined()
      expect(rebuild).toHaveBeenCalledTimes(2)
    }
  })

  it('leaves a node that something else put on the light', () => {
    const { light, sun } = setup()
    sun.setFactor(shade, light)
    const other = {}
    ;(light.shadow as { shadowNode?: unknown }).shadowNode = other
    sun.setFactor(undefined, light)
    expect(shadowNode(light)).toBe(other)
  })

  it('puts nothing on the light without a factor or cascades', () => {
    const { rebuild, light, sun } = setup()
    sun.setCascades(undefined, light, undefined as never, undefined as never)
    expect(shadowNode(light)).toBeUndefined()
    expect(rebuild).not.toHaveBeenCalled()
  })
})
