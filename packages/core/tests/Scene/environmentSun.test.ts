import { DataTexture, DataUtils, DirectionalLight, Euler, FloatType, HalfFloatType, MathUtils, RGBAFormat } from 'three'
import { describe, expect, it } from 'vitest'
import { aimAtSun, findSky, findSun, lightState, restoreLight, sunWorldDirection } from '../../src/Scene/environmentSun'

const W = 64
const H = 32

/** An equirectangular sky of 1 with a sun of 1000, warm, at pixel (x, y) and the one right of it */
function sky({ x = 32, y = 24, half = false, flipY = false } = {}) {
  const values = new Float32Array(W * H * 4).fill(1)
  for (const sx of [x, x + 1]) {
    const i = (y * W + sx) * 4
    values.set([1000, 800, 600, 1], i)
  }
  const texture = half
    ? new DataTexture(Uint16Array.from(values, v => DataUtils.toHalfFloat(v)), W, H, RGBAFormat, HalfFloatType)
    : new DataTexture(values, W, H, RGBAFormat, FloatType)
  texture.flipY = flipY
  return texture
}

/** The direction three samples pixel column x and row y in, as a v without flipping */
function expected(x: number, v: number) {
  const longitude = ((x + 0.5) / W - 0.5) * 2 * Math.PI
  const latitude = (v - 0.5) * Math.PI
  return [
    Math.cos(latitude) * Math.cos(longitude),
    Math.sin(latitude),
    Math.cos(latitude) * Math.sin(longitude),
  ]
}

describe('findSun', () => {
  it('finds the brightest spot, its color and its light, in float and half float maps', () => {
    for (const half of [false, true]) {
      const sun = findSun(sky({ half }))!
      // Between the two sun pixels, row 24 of 32 counted from the bottom: well above the horizon
      const a = expected(32, 24.5 / H)
      const b = expected(33, 24.5 / H)
      const mid = a.map((n, i) => (n + b[i]!) / 2)
      const length = Math.hypot(...mid)
      expect(sun.direction.toArray().map(n => Number(n.toFixed(3)))).toEqual(mid.map(n => Number((n / length).toFixed(3))))
      expect(sun.direction.y).toBeGreaterThan(0.7)
      expect(sun.color.r).toBe(1)
      expect(sun.color.g).toBeCloseTo(0.8, 2)
      expect(sun.irradiance).toBeGreaterThan(0)
    }
  })

  it('reads row 0 as the top of the picture when the map is flipped on upload', () => {
    // The same row is low in the sky then, below the horizon
    expect(findSun(sky({ flipY: true }))!.direction.y).toBeLessThan(-0.7)
  })

  it('has none for a map it can\'t read', () => {
    const texture = new DataTexture(new Uint8Array(W * H * 4), W, H)
    expect(findSun(texture)).toBeUndefined()
  })
})

describe('the sun in the world', () => {
  it('turns with the environment\'s rotation', () => {
    const sun = {
      ...findSun(sky())!,
    }
    sun.direction = sun.direction.clone().set(1, 0, 0)
    const turned = sunWorldDirection(sun, new Euler(0, MathUtils.degToRad(90), 0, 'YXZ'))
    expect(turned.toArray().map(n => Number(n.toFixed(5)) + 0)).toEqual([0, 0, -1])
  })

  it('aims a light from it at the same distance, dark below the horizon, and can be put back', () => {
    const light = new DirectionalLight(0xFFFFFF, 1)
    light.position.set(0, 20, 40)
    const before = lightState(light)
    const map = sky()

    expect(aimAtSun(light, map, { resource: 'sky', intensity: 2, sunIntensity: 0.5 }, new Euler())).toBe(true)
    const sun = findSun(map)!
    expect(light.position.clone().normalize().toArray().map(n => Number(n.toFixed(4)))).toEqual(sun.direction.toArray().map(n => Number(n.toFixed(4))))
    expect(light.position.length()).toBeCloseTo(before.position.length())
    expect(light.intensity).toBeCloseTo(sun.irradiance)
    expect(light.color.r).toBe(1)

    // Tipped under the horizon: the sun has set
    aimAtSun(light, map, { resource: 'sky' }, new Euler(Math.PI, 0, 0, 'YXZ'))
    expect(light.intensity).toBe(0)

    restoreLight(light, before)
    expect(light.position.toArray()).toEqual([0, 20, 40])
    expect(light.intensity).toBe(1)
  })
})

describe('findSky', () => {
  it('averages the sky above and around the horizon, without the sun', () => {
    const W = 64
    const H = 32
    const values = new Float32Array(W * H * 4)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const up = (y + 0.5) / H > 0.5
        values.set(up
          ? [0.2, 0.3, 0.8, 1]
          : [0.1, 0.1, 0.1, 1], (y * W + x) * 4)
      }
    }
    // A blinding sun high up, which shouldn't count
    values.set([5000, 5000, 5000, 1], (28 * W + 10) * 4)
    const sky = findSky(new DataTexture(values, W, H, RGBAFormat, FloatType))!
    expect(sky.above.r).toBeCloseTo(0.2, 3)
    expect(sky.above.b).toBeCloseTo(0.8, 3)
    // Half sky, half ground around the horizon
    expect(sky.horizon.b).toBeGreaterThan(0.3)
    expect(sky.horizon.b).toBeLessThan(0.6)
  })

  it('has nothing for a map it can\'t read', () => {
    expect(findSky(new DataTexture(new Uint8Array(4), 1, 1))).toBeUndefined()
  })
})
