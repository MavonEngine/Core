import type { DirectionalLight, Euler, Texture } from 'three'
import type { SceneEnvironment } from './types'
import { Color, DataUtils, FloatType, HalfFloatType, Vector3 } from 'three'

/*
 * The sun of an HDR environment map: where its brightest spot is, its color and how much light it gives, so a
 * shadow-casting light can stand in for it. An environment map lights a scene but casts no shadows.
 */

/** The sun of a map, in the map's own directions (before the scene's environment rotation) */
export interface EnvironmentSun {
  /** Unit vector towards the sun, as three samples an equirectangular map (+y up) */
  direction: Vector3
  /** Its color, brightest channel 1 */
  color: Color
  /**
   * The light it gives a surface facing it, in three's units: what a directional light's intensity is. The map's
   * intensity multiplies it like the rest of the map
   */
  irradiance: number
}

/** Pixels within this share of the brightest one are the sun */
const SUN_THRESHOLD = 0.5
/** About this many pixels across are read, at most: a sun is still several pixels wide at that */
const SAMPLES_ACROSS = 1024
/** A sun so low it lights nothing: the light is off below this height (sin of the angle above the horizon) */
const HORIZON = 0.02

const found = new WeakMap<Texture, EnvironmentSun | null>()

/** The channel values of an HDR map's pixels, half floats read as numbers */
function reader(texture: Texture): ((index: number) => number) | undefined {
  const data = (texture.image as { data?: ArrayLike<number> } | undefined)?.data
  if (!data)
    return undefined
  if (texture.type === HalfFloatType && data instanceof Uint16Array)
    return index => DataUtils.fromHalfFloat(data[index]!)
  if (texture.type === FloatType || data instanceof Float32Array)
    return index => data[index]!
  return undefined
}

/**
 * Find the sun of an equirectangular HDR map: the brightest pixels, weighted by how bright and how much of the sphere
 * they cover. Undefined for a map whose pixels can't be read, like an 8-bit image. Worked out once per map
 */
export function findSun(texture: Texture): EnvironmentSun | undefined {
  if (found.has(texture))
    return found.get(texture) ?? undefined

  const { width, height } = (texture.image ?? {}) as { width?: number, height?: number }
  const read = reader(texture)
  if (!read || !width || !height) {
    found.set(texture, null)
    return undefined
  }
  const channels = Math.round(((texture.image as { data: ArrayLike<number> }).data.length) / (width * height))
  const stride = Math.max(1, Math.floor(width / SAMPLES_ACROSS))
  const pixel = (x: number, y: number): [number, number, number] => {
    const i = (y * width + x) * channels
    return channels >= 3
      ? [
          read(i),
          read(i + 1),
          read(i + 2),
        ]
      : [
          read(i),
          read(i),
          read(i),
        ]
  }
  const luminance = ([r, g, b]: [number, number, number]) => 0.2126 * r + 0.7152 * g + 0.0722 * b

  let brightest = 0
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride)
      brightest = Math.max(brightest, luminance(pixel(x, y)))
  }
  if (!(brightest > 0)) {
    found.set(texture, null)
    return undefined
  }

  const direction = new Vector3()
  const color = new Color(0, 0, 0)
  let irradiance = 0
  // The sphere a sample stands for: an equirectangular pixel covers less of it towards the poles
  const pixelSolidAngle = (2 * Math.PI / width) * (Math.PI / height) * stride * stride
  for (let y = 0; y < height; y += stride) {
    // Row 0 is the top of the picture when the texture is flipped on upload, the bottom when it isn't
    const v = texture.flipY
      ? 1 - (y + 0.5) / height
      : (y + 0.5) / height
    const latitude = (v - 0.5) * Math.PI
    for (let x = 0; x < width; x += stride) {
      const rgb = pixel(x, y)
      const lum = luminance(rgb)
      if (lum < brightest * SUN_THRESHOLD)
        continue
      // three's equirectangular lookup: u = atan2(z, x) / 2π + 0.5, v = asin(y) / π + 0.5
      const longitude = ((x + 0.5) / width - 0.5) * 2 * Math.PI
      const light = lum * Math.cos(latitude) * pixelSolidAngle
      direction.x += Math.cos(latitude) * Math.cos(longitude) * light
      direction.y += Math.sin(latitude) * light
      direction.z += Math.cos(latitude) * Math.sin(longitude) * light
      color.r += rgb[0] * light
      color.g += rgb[1] * light
      color.b += rgb[2] * light
      irradiance += light
    }
  }

  const strongest = Math.max(color.r, color.g, color.b)
  const sun = direction.lengthSq() > 0 && strongest > 0
    ? {
        direction: direction.normalize(),
        color: color.multiplyScalar(1 / strongest),
        irradiance,
      }
    : null
  found.set(texture, sun)
  return sun ?? undefined
}

/** The sun's direction in the world, with the environment's rotation and tilt (three turns the map's lookups back) */
export function sunWorldDirection(sun: EnvironmentSun, rotation: Euler): Vector3 {
  return sun.direction.clone().applyEuler(rotation)
}

/** What a light was before it stood in for the sun, to put it back */
export interface LightState {
  position: Vector3
  color: Color
  intensity: number
}

export function lightState(light: DirectionalLight): LightState {
  return {
    position: light.position.clone(),
    color: light.color.clone(),
    intensity: light.intensity,
  }
}

export function restoreLight(light: DirectionalLight, state: LightState) {
  light.position.copy(state.position)
  light.color.copy(state.color)
  light.intensity = state.intensity
}

/**
 * Make `light` the environment map's sun: shining from its direction, at its distance from its target now, with its
 * color and light times the environment's intensity and `sunIntensity`. A sun below the horizon gives no light.
 * Returns false when the map has no sun that can be found
 */
export function aimAtSun(light: DirectionalLight, map: Texture, environment: SceneEnvironment, rotation: Euler): boolean {
  const sun = findSun(map)
  if (!sun)
    return false
  const direction = sunWorldDirection(sun, rotation)
  const distance = light.position.distanceTo(light.target.position) || 50
  light.position.copy(light.target.position).addScaledVector(direction, distance)
  light.color.copy(sun.color)
  light.intensity = direction.y < HORIZON
    ? 0
    : sun.irradiance * (environment.intensity ?? 1) * (environment.sunIntensity ?? 1)
  return true
}

/** An environment map's sky light: its average light from above and around the horizon, without the sun's spot */
export interface EnvironmentSky {
  /** From the upper half, linear RGB, as the map's pixels have it (before its intensity) */
  above: Color
  /** From a band 20° either side of the horizon */
  horizon: Color
}

const skies = new WeakMap<Texture, EnvironmentSky | null>()

/**
 * The sky light of an equirectangular HDR map (see EnvironmentSky): for what should be lit by the sky the map shows,
 * like clouds. Undefined for a map whose pixels can't be read. Worked out once per map
 */
export function findSky(texture: Texture): EnvironmentSky | undefined {
  if (skies.has(texture))
    return skies.get(texture) ?? undefined

  const { width, height } = (texture.image ?? {}) as { width?: number, height?: number }
  const read = reader(texture)
  if (!read || !width || !height) {
    skies.set(texture, null)
    return undefined
  }
  const channels = Math.round(((texture.image as { data: ArrayLike<number> }).data.length) / (width * height))
  const stride = Math.max(1, Math.floor(width / 256))
  const pixel = (x: number, y: number): [number, number, number] => {
    const i = (y * width + x) * channels
    return channels >= 3
      ? [
          read(i),
          read(i + 1),
          read(i + 2),
        ]
      : [
          read(i),
          read(i),
          read(i),
        ]
  }
  const luminance = ([r, g, b]: [number, number, number]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
  const sun = findSun(texture)
  let brightest = 0
  if (sun) {
    for (let y = 0; y < height; y += stride) {
      for (let x = 0; x < width; x += stride)
        brightest = Math.max(brightest, luminance(pixel(x, y)))
    }
  }

  const above = new Color(0, 0, 0)
  const horizon = new Color(0, 0, 0)
  let aboveWeight = 0
  let horizonWeight = 0
  const band = 20 * Math.PI / 180
  for (let y = 0; y < height; y += stride) {
    const v = texture.flipY
      ? 1 - (y + 0.5) / height
      : (y + 0.5) / height
    const latitude = (v - 0.5) * Math.PI
    // Each pixel weighed by how much of the sphere it covers
    const weight = Math.cos(latitude)
    for (let x = 0; x < width; x += stride) {
      const rgb = pixel(x, y)
      // The sun is the sun light's
      if (sun && luminance(rgb) >= brightest * SUN_THRESHOLD)
        continue
      if (latitude > 0) {
        above.r += rgb[0] * weight
        above.g += rgb[1] * weight
        above.b += rgb[2] * weight
        aboveWeight += weight
      }
      if (Math.abs(latitude) < band) {
        horizon.r += rgb[0] * weight
        horizon.g += rgb[1] * weight
        horizon.b += rgb[2] * weight
        horizonWeight += weight
      }
    }
  }
  const sky = aboveWeight > 0 && horizonWeight > 0
    ? {
        above: above.multiplyScalar(1 / aboveWeight),
        horizon: horizon.multiplyScalar(1 / horizonWeight),
      }
    : null
  skies.set(texture, sky)
  return sky ?? undefined
}
