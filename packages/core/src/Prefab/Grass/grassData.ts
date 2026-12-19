import { decodeBytes, encodeBytes } from '../../Terrain/codec'
import { readProps } from '../Sky/props'

/*
 * A grass layer's settings and its density map: how thick the grass grows across its square, 0 – 255 per cell,
 * painted with the Vegetation brushes. Saved compressed in the scene's props, like a terrain's splatmap.
 */

export const GRASS_TYPE = 'prefab:Grass'

export interface GrassProps {
  /** The square it covers (m), centred on its position */
  size: number
  /** Metres per cell of the density map */
  cellSize: number
  /** Blades per m² where the density is full */
  bladesPerSquareMeter: number
  /** Blade heights (m), from the shortest to the tallest */
  height: [number, number]
  /** Blade width at the base (m) */
  width: number
  /** Colours at the base and the tip (CSS) */
  baseColor: string
  tipColor: string
  /** How much a blade's colour varies, 0 – 1 */
  colorVariation: number
  /** How far blades sway with no wind, 0 – 1 */
  sway: number
  /** How far the Wind bends them, times the usual */
  windResponse: number
  /** How far apart the clumps blades grow in are (m): each is about this wide */
  clumpSize: number
  /**
   * How much blades grow in clumps, 0 – 1: drawn together, mostly as tall, as dark and turned as their clump, and
   * leaning out from its middle. 0: each grows its own way
   */
  clumping: number
  /** How rough the blades are, 0 – 1: smoother ones catch the sun, the moon and lamps in brighter, sharper glints */
  roughness: number
  /** How much light comes through a blade lit from behind, 0 – 1 */
  translucency: number
  /** Full detail out to here (m), fewer and wider blades past it */
  lodDistance: number
  /** Drawn out to here (m), thinning out over its last fifth */
  maxDistance: number
  castShadow: boolean
  receiveShadow: boolean
  /** Where the blades fall: change it for another arrangement of the same density */
  seed: number
  /** The density map, encoded; none when it is empty */
  density?: string
}

export const GRASS_DEFAULTS: GrassProps = {
  size: 32,
  cellSize: 0.5,
  bladesPerSquareMeter: 80,
  height: [0.35, 0.7],
  width: 0.04,
  baseColor: '#2b4716',
  tipColor: '#9cb84e',
  colorVariation: 0.3,
  sway: 0.25,
  windResponse: 1,
  clumpSize: 0.8,
  clumping: 0.6,
  roughness: 0.45,
  translucency: 0.5,
  lodDistance: 25,
  maxDistance: 70,
  castShadow: false,
  receiveShadow: true,
  seed: 1,
}

export function grassPropsFrom(props?: Record<string, unknown>): GrassProps {
  const out = readProps(GRASS_DEFAULTS, props)
  out.size = Math.min(4096, Math.max(1, out.size))
  out.cellSize = Math.min(8, Math.max(0.1, out.cellSize))
  out.bladesPerSquareMeter = Math.min(1000, Math.max(0, out.bladesPerSquareMeter))
  out.clumpSize = Math.min(10, Math.max(0.1, out.clumpSize))
  out.clumping = Math.min(1, Math.max(0, out.clumping))
  out.roughness = Math.min(1, Math.max(0.05, out.roughness))
  out.translucency = Math.min(1, Math.max(0, out.translucency))
  out.height = [
    Math.max(0.01, Math.min(...out.height)),
    Math.max(0.01, ...out.height),
  ]
  if (typeof props?.density === 'string')
    out.density = props.density
  return out
}

/** Cells per side for a square of `size` m at `cellSize` m each */
export function densityResolution(size: number, cellSize: number): number {
  return Math.min(2048, Math.max(2, Math.round(size / cellSize)))
}

/** How thick vegetation (grass, foliage) grows across a layer's square, `resolution` cells per side */
export class DensityMap {
  readonly data: Uint8Array

  constructor(readonly resolution: number, readonly size: number, data?: Uint8Array) {
    this.data = data && data.length === resolution * resolution
      ? data
      : new Uint8Array(resolution * resolution)
  }

  /** From the props, or empty when they have none (or a broken one) */
  static fromProps(props: Pick<GrassProps, 'size' | 'cellSize' | 'density'>): DensityMap {
    const resolution = densityResolution(props.size, props.cellSize)
    let data: Uint8Array | undefined
    if (props.density) {
      try {
        data = decodeBytes(props.density)
      }
      catch {
        data = undefined
      }
    }
    return new DensityMap(resolution, props.size, data)
  }

  /** Undefined when it's empty, so an unpainted layer saves nothing */
  encode(): string | undefined {
    return this.data.some(v => v > 0)
      ? encodeBytes(this.data)
      : undefined
  }

  /** 0 – 1 at local (x, z), between the cells around it; 0 outside */
  sample(x: number, z: number): number {
    const n = this.resolution
    const gx = (x / this.size + 0.5) * n - 0.5
    const gz = (z / this.size + 0.5) * n - 0.5
    if (gx < -0.5 || gz < -0.5 || gx > n - 0.5 || gz > n - 0.5)
      return 0
    const x0 = Math.max(0, Math.min(n - 1, Math.floor(gx)))
    const z0 = Math.max(0, Math.min(n - 1, Math.floor(gz)))
    const x1 = Math.min(n - 1, x0 + 1)
    const z1 = Math.min(n - 1, z0 + 1)
    const fx = Math.min(1, Math.max(0, gx - x0))
    const fz = Math.min(1, Math.max(0, gz - z0))
    const d = this.data
    const top = d[z0 * n + x0]! * (1 - fx) + d[z0 * n + x1]! * fx
    const bottom = d[z1 * n + x0]! * (1 - fx) + d[z1 * n + x1]! * fx
    return (top * (1 - fz) + bottom * fz) / 255
  }

  /**
   * Paint a disc around local (x, z): towards full density (or none, erasing) by `strength`, softer towards the edge by
   * `falloff`. Returns the local square it touched, [minX, minZ, maxX, maxZ], or undefined when it was outside
   */
  paint(x: number, z: number, radius: number, strength: number, falloff: number, erase: boolean): [number, number, number, number] | undefined {
    const n = this.resolution
    const cell = this.size / n
    const c0 = Math.max(0, Math.floor((x - radius) / cell + n / 2))
    const c1 = Math.min(n - 1, Math.ceil((x + radius) / cell + n / 2))
    const r0 = Math.max(0, Math.floor((z - radius) / cell + n / 2))
    const r1 = Math.min(n - 1, Math.ceil((z + radius) / cell + n / 2))
    if (c0 > c1 || r0 > r1)
      return undefined
    const inner = radius * (1 - Math.min(1, Math.max(0, falloff)))
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const cx = (col + 0.5 - n / 2) * cell
        const cz = (row + 0.5 - n / 2) * cell
        const d = Math.hypot(cx - x, cz - z)
        if (d > radius)
          continue
        const edge = d <= inner
          ? 1
          : 1 - (d - inner) / Math.max(radius - inner, 1e-6)
        const amount = Math.min(1, Math.max(0, strength)) * edge * edge * (3 - 2 * edge)
        const i = row * n + col
        const v = this.data[i]!
        this.data[i] = Math.round(erase
          ? v * (1 - amount)
          : v + (255 - v) * amount)
      }
    }
    return [
      (c0 - n / 2) * cell,
      (r0 - n / 2) * cell,
      (c1 + 1 - n / 2) * cell,
      (r1 + 1 - n / 2) * cell,
    ]
  }

  /** The same density over a new square or cell size */
  resample(resolution: number, size: number): DensityMap {
    const next = new DensityMap(resolution, size)
    for (let row = 0; row < resolution; row++) {
      for (let col = 0; col < resolution; col++) {
        const x = (col + 0.5) / resolution * size - size / 2
        const z = (row + 0.5) / resolution * size - size / 2
        next.data[row * resolution + col] = Math.round(this.sample(x, z) * 255)
      }
    }
    return next
  }
}
