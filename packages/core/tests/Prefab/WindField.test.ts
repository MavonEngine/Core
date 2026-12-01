import { describe, expect, it } from 'vitest'
import { SkyState, WIND_DEFAULTS } from '../../src/Prefab/Sky/skyState'
import { perlin3, WIND_FIELD, windFieldAt } from '../../src/Prefab/Sky/windField'

describe('perlin3', () => {
  it('is smooth, about -1 – 1, zero on the lattice', () => {
    expect(perlin3(3, 4, 5)).toBeCloseTo(0, 6)
    let min = Infinity
    let max = -Infinity
    for (let i = 0; i < 2000; i++) {
      const v = perlin3(i * 0.37, i * 0.11, i * 0.07)
      min = Math.min(min, v)
      max = Math.max(max, v)
    }
    expect(min).toBeGreaterThan(-1.3)
    expect(max).toBeLessThan(1.3)
    expect(max - min).toBeGreaterThan(1)
    expect(Math.abs(perlin3(1.5, 2.5, 0.5) - perlin3(1.501, 2.5, 0.5))).toBeLessThan(0.01)
  })
})

describe('the wind from place to place', () => {
  const still = { x: 0, z: 0 }

  it('is stronger in some places and weaker in others, around the Wind\'s own', () => {
    const strengths: number[] = []
    for (let x = 0; x < 400; x += 7) {
      for (let z = 0; z < 400; z += 7)
        strengths.push(windFieldAt(x, z, still, 0, 0.5, 10).strength)
    }
    const mean = strengths.reduce((a, b) => a + b, 0) / strengths.length
    expect(mean).toBeGreaterThan(0.9)
    expect(mean).toBeLessThan(1.1)
    expect(Math.max(...strengths)).toBeGreaterThan(1.3)
    expect(Math.min(...strengths)).toBeLessThan(0.7)
  })

  it('is the Wind\'s own everywhere when it doesn\'t gust or veer', () => {
    expect(windFieldAt(123, -45, still, 7, 0, 0)).toEqual({ strength: 1, turn: 0 })
  })

  it('drifts downwind and changes as it goes', () => {
    const drift = { x: -50, z: 0 }
    // What was at x = 0 is at x = 50 · travel once the air has moved 50 m along +x (offset -50), at the same time
    expect(windFieldAt(50 * WIND_FIELD.travel, 0, drift, 0, 0.5, 10).strength).toBeCloseTo(windFieldAt(0, 0, still, 0, 0.5, 10).strength, 6)
    expect(windFieldAt(0, 0, still, 20, 0.5, 10).strength).not.toBeCloseTo(windFieldAt(0, 0, still, 0, 0.5, 10).strength, 2)
  })

  it('scales and turns skyState\'s wind at a point, and is none without a Wind', () => {
    const sky = new SkyState()
    expect(sky.windAt(10, 10).length()).toBe(0)
    sky.useWind({
      ...WIND_DEFAULTS,
      speed: 10,
      gustiness: 0.5,
      veer: 20,
    })
    sky.advance(1)
    const here = sky.windAt(0, 0)
    const there = sky.windAt(60, 25)
    expect(here.length()).not.toBeCloseTo(there.length(), 1)
    const { strength } = windFieldAt(0, 0, sky.windOffset, sky.windClock, 0.5, 20)
    expect(here.length()).toBeCloseTo(sky.windVelocity.length() * strength, 6)
  })
})
