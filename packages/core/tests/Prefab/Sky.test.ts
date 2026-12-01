import { MathUtils, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { readProps } from '../../src/Prefab/Sky/props'
import { LUNAR_MONTH, moonAge, moonDirection, starRotation, sunDirection } from '../../src/Prefab/Sky/solar'

function at(time: number, more: Partial<{ dayOfYear: number, latitude: number, north: number }> = {}) {
  return {
    time,
    dayOfYear: 172,
    latitude: 47,
    north: 0,
    ...more,
  }
}

/** Degrees above the horizon */
const elevation = (v: Vector3) => MathUtils.radToDeg(Math.asin(v.y))

describe('sunDirection', () => {
  it('stands highest at noon, due south in the northern hemisphere', () => {
    const noon = sunDirection(at(12))
    // Midsummer at 47° N: 90 - 47 + 23.44
    expect(elevation(noon)).toBeCloseTo(66.44, 0)
    expect(noon.x).toBeCloseTo(0, 5)
    // South is +z (north is -z)
    expect(noon.z).toBeGreaterThan(0)
    expect(elevation(sunDirection(at(9)))).toBeLessThan(elevation(noon))
  })

  it('rises in the east and sets in the west', () => {
    expect(sunDirection(at(7)).x).toBeGreaterThan(0)
    expect(sunDirection(at(17)).x).toBeLessThan(0)
  })

  it('is below the horizon at midnight and up longer in summer than in winter', () => {
    expect(sunDirection(at(0)).y).toBeLessThan(0)
    const hoursUp = (dayOfYear: number) => {
      let up = 0
      for (let t = 0; t < 24; t += 0.05) {
        up += sunDirection(at(t, { dayOfYear })).y > 0
          ? 0.05
          : 0
      }
      return up
    }
    expect(hoursUp(172)).toBeGreaterThan(15)
    expect(hoursUp(355)).toBeLessThan(9)
  })

  it('stands north at noon in the southern hemisphere', () => {
    expect(sunDirection(at(12, { latitude: -33 })).z).toBeLessThan(0)
  })

  it('turns with the world\'s north', () => {
    // North turned to +x: the noon sun, south, is then towards -x
    const noon = sunDirection(at(12, { north: 90 }))
    expect(noon.x).toBeLessThan(-0.3)
    expect(noon.z).toBeCloseTo(0, 5)
  })
})

describe('the moon', () => {
  it('ages through a lunar month', () => {
    expect(moonAge(at(0, { dayOfYear: 0 }))).toBeCloseTo(0, 5)
    expect(moonAge(at(0, { dayOfYear: LUNAR_MONTH / 2 }))).toBeCloseTo(0.5, 5)
  })

  it('is beside the sun when new and opposite it when full', () => {
    const newMoon = at(10, { dayOfYear: LUNAR_MONTH * 6 - 10 / 24 })
    expect(moonDirection(newMoon).angleTo(sunDirection(newMoon))).toBeLessThan(0.1)
    const full = at(10, { dayOfYear: LUNAR_MONTH * 5.5 - 10 / 24 })
    expect(moonDirection(full).angleTo(sunDirection(full))).toBeGreaterThan(Math.PI * 0.85)
  })
})

describe('starRotation', () => {
  it('keeps the celestial pole still', () => {
    const lat = MathUtils.degToRad(47)
    const pole = new Vector3(0, Math.sin(lat), -Math.cos(lat))
    for (const time of [0, 6, 13.5])
      expect(pole.clone().applyMatrix4(starRotation(at(time))).distanceTo(pole)).toBeLessThan(1e-6)
    // and turns the rest
    const east = new Vector3(1, 0, 0)
    expect(east.clone().applyMatrix4(starRotation(at(6))).distanceTo(east.clone().applyMatrix4(starRotation(at(0))))).toBeGreaterThan(0.5)
  })
})

describe('readProps', () => {
  const defaults = {
    speed: 5,
    on: true,
    mode: 'flat',
    albedo: [0.1, 0.2, 0.3] as [number, number, number],
  }

  it('takes the values of the right type and leaves the rest at their defaults', () => {
    expect(readProps(defaults, {
      speed: 8,
      on: false,
      mode: 'volumetric',
      albedo: [1, 1, 1],
      other: 3,
    })).toEqual({
      speed: 8,
      on: false,
      mode: 'volumetric',
      albedo: [1, 1, 1],
    })
    expect(readProps(defaults, {
      speed: 'fast',
      on: 1,
      mode: 2,
      albedo: [1, 1],
    })).toEqual(defaults)
    expect(readProps(defaults, { speed: Number.NaN })).toEqual(defaults)
    expect(readProps(defaults)).toEqual(defaults)
  })

  it('never shares arrays with the defaults', () => {
    const props = readProps(defaults)
    props.albedo[0] = 9
    expect(defaults.albedo[0]).toBe(0.1)
  })
})
