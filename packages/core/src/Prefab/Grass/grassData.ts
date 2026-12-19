import { decodeBytes, encodeBytes } from '../../Terrain/codec'
import { readProps } from '../Sky/props'

/*
 * A grass layer's settings, its density map (how thick the grass grows across its square, 0 – 255 per cell) and its
 * type map (which of its grass types grows in each cell), painted with the Vegetation brushes. Saved compressed in the
 * scene's props, like a terrain's splatmap.
 */

export const GRASS_TYPE = 'prefab:Grass'

/** The most grass types a layer has */
export const MAX_GRASS_TYPES = 16

/** One kind of grass a layer grows: a lawn, a meadow, tall prairie, reeds... Where it grows is the type map's */
export interface GrassType {
  name: string
  /** Share of the layer's blades per m² it grows at full density, 0 – 1: thinner grass for sparser kinds */
  density: number
  /** Blade heights (m), from the shortest to the tallest */
  height: [number, number]
  /** Blade width at the base (m) */
  width: number
  /** Colours at the base and the tip (CSS) */
  baseColor: string
  tipColor: string
  /** How much a blade's colour varies, 0 – 1 */
  colorVariation: number
  /** How far blades lean and droop at rest, 0 – 1 */
  lean: number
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
  /**
   * Share of its blades that carry a head at the tip, 0 – 1: a seed head, an ear or a flower. Those blades are thin
   * stems, and droop under it
   */
  seedHeads: number
  /** A spike (a seed head, an ear, a cattail, a plume) along the stem's top, or a flower (petals round a middle) on it */
  headShape: GrassHeadShape
  /** A spike's length, of its blade's height */
  headLength: number
  /** A spike's thickness or a flower's breadth (m) */
  headWidth: number
  /** A spike's colour, or a flower's petals' (CSS) */
  headColor: string
  /** A flower's middle (CSS) */
  headCenterColor: string
  /** How far a head bows its stem over, 0 – 1 */
  headDroop: number
}

export type GrassHeadShape = 'spike' | 'flower'

export const GRASS_TYPE_DEFAULTS: GrassType = {
  name: 'grass',
  density: 1,
  height: [0.35, 0.7],
  width: 0.04,
  baseColor: '#2b4716',
  tipColor: '#9cb84e',
  colorVariation: 0.3,
  lean: 0.5,
  sway: 0.25,
  windResponse: 1,
  clumpSize: 0.8,
  clumping: 0.6,
  roughness: 0.45,
  translucency: 0.5,
  seedHeads: 0,
  headShape: 'spike',
  headLength: 0.2,
  headWidth: 0.03,
  headColor: '#b5a77a',
  headCenterColor: '#4a3520',
  headDroop: 0.3,
}

export interface GrassProps {
  /** The square it covers (m), centred on its position */
  size: number
  /** Metres per cell of the density and type maps */
  cellSize: number
  /** Blades per m² where the density is full, for a type of full density */
  bladesPerSquareMeter: number
  /** Its kinds of grass, at least one: the type map picks one for each cell, the first where it's unpainted */
  types: GrassType[]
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
  /** The type map, encoded; none when it is all the first type */
  typeMap?: string
}

export const GRASS_DEFAULTS: GrassProps = {
  size: 32,
  cellSize: 0.5,
  bladesPerSquareMeter: 80,
  types: [
    structuredClone(GRASS_TYPE_DEFAULTS),
  ],
  lodDistance: 25,
  maxDistance: 70,
  castShadow: false,
  receiveShadow: true,
  seed: 1,
}

/** A grass type from what a scene file (or game code) says, sensible where it says nothing or nonsense */
export function grassTypeFrom(props?: Record<string, unknown>): GrassType {
  const out = readProps(GRASS_TYPE_DEFAULTS, props)
  const unit = (v: number) => Math.min(1, Math.max(0, v))
  out.density = unit(out.density)
  out.height = [
    Math.max(0.01, Math.min(...out.height)),
    Math.max(0.01, ...out.height),
  ]
  out.width = Math.min(1, Math.max(0.002, out.width))
  out.colorVariation = unit(out.colorVariation)
  out.lean = unit(out.lean)
  out.sway = unit(out.sway)
  out.windResponse = Math.min(5, Math.max(0, out.windResponse))
  out.clumpSize = Math.min(10, Math.max(0.1, out.clumpSize))
  out.clumping = unit(out.clumping)
  out.roughness = Math.min(1, Math.max(0.05, out.roughness))
  out.translucency = unit(out.translucency)
  out.seedHeads = unit(out.seedHeads)
  if (out.headShape !== 'spike' && out.headShape !== 'flower')
    out.headShape = 'spike'
  out.headLength = Math.min(0.8, Math.max(0.02, out.headLength))
  out.headWidth = Math.min(0.5, Math.max(0.002, out.headWidth))
  out.headDroop = unit(out.headDroop)
  return out
}

/**
 * A layer's settings from its props. A layer saved before it had types has its blades' settings (height, colours...)
 * in its props themselves: they are its one type
 */
export function grassPropsFrom(props?: Record<string, unknown>): GrassProps {
  const { types: _types, ...layerDefaults } = GRASS_DEFAULTS
  const out: GrassProps = {
    ...readProps(layerDefaults, props),
    types: [],
  }
  out.size = Math.min(4096, Math.max(1, out.size))
  out.cellSize = Math.min(8, Math.max(0.1, out.cellSize))
  out.bladesPerSquareMeter = Math.min(1000, Math.max(0, out.bladesPerSquareMeter))
  const types = Array.isArray(props?.types)
    ? props.types.filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    : []
  out.types = types.length
    ? types.slice(0, MAX_GRASS_TYPES).map(t => grassTypeFrom(t))
    : [
        grassTypeFrom(props),
      ]
  if (typeof props?.density === 'string')
    out.density = props.density
  if (typeof props?.typeMap === 'string')
    out.typeMap = props.typeMap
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

/** A 0 – 1 of a cell's own, for the ragged edges of painted types */
function cellNoise(col: number, row: number): number {
  let h = (Math.imul(col, 0x8DA6B343) ^ Math.imul(row, 0xD8163841)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x7FEB352D) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x846CA68B) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000
}

/** Which grass type grows in each cell of a layer's square (its index in the layer's types), `resolution` per side */
export class TypeMap {
  readonly data: Uint8Array

  constructor(readonly resolution: number, readonly size: number, data?: Uint8Array) {
    this.data = data && data.length === resolution * resolution
      ? data
      : new Uint8Array(resolution * resolution)
  }

  /** From the props, or all the first type when they have none (or a broken one) */
  static fromProps(props: Pick<GrassProps, 'size' | 'cellSize' | 'typeMap'>): TypeMap {
    const resolution = densityResolution(props.size, props.cellSize)
    let data: Uint8Array | undefined
    if (props.typeMap) {
      try {
        data = decodeBytes(props.typeMap)
      }
      catch {
        data = undefined
      }
    }
    return new TypeMap(resolution, props.size, data)
  }

  /** Undefined when it's all the first type, so a layer of one type saves nothing */
  encode(): string | undefined {
    return this.data.some(v => v > 0)
      ? encodeBytes(this.data)
      : undefined
  }

  /** The type of the cell local (x, z) is in (the nearest at the edge) */
  sample(x: number, z: number): number {
    const n = this.resolution
    const col = Math.max(0, Math.min(n - 1, Math.floor((x / this.size + 0.5) * n)))
    const row = Math.max(0, Math.min(n - 1, Math.floor((z / this.size + 0.5) * n)))
    return this.data[row * n + col]!
  }

  /**
   * Paint `type` in a disc around local (x, z): all of it inside, a ragged edge over its outer `falloff` (cells there
   * take it the more likely the further in they are). Returns the local square it touched, as DensityMap.paint
   */
  paint(x: number, z: number, radius: number, type: number, falloff: number): [number, number, number, number] | undefined {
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
        const d = Math.hypot((col + 0.5 - n / 2) * cell - x, (row + 0.5 - n / 2) * cell - z)
        if (d > radius)
          continue
        const edge = d <= inner
          ? 1
          : 1 - (d - inner) / Math.max(radius - inner, 1e-6)
        if (edge > cellNoise(col, row))
          this.data[row * n + col] = type
      }
    }
    return [
      (c0 - n / 2) * cell,
      (r0 - n / 2) * cell,
      (c1 + 1 - n / 2) * cell,
      (r1 + 1 - n / 2) * cell,
    ]
  }

  /** The same types over a new square or cell size */
  resample(resolution: number, size: number): TypeMap {
    const next = new TypeMap(resolution, size)
    for (let row = 0; row < resolution; row++) {
      for (let col = 0; col < resolution; col++)
        next.data[row * resolution + col] = this.sample((col + 0.5) / resolution * size - size / 2, (row + 0.5) / resolution * size - size / 2)
    }
    return next
  }
}
