import type { DensityMap, GrassProps, TypeMap } from './grassData'
import { seededRandom } from '../../Terrain/codec'
import { LATTICE_SHIFT, latticeHash } from '../Sky/windField'

/*
 * Where a chunk's blades stand: scattered at random (the same every time for the layer's seed and the chunk), kept as
 * often as the density says, on the ground below them. In world space, so the blades are drawn without a transform.
 */

/** Metres per side of a chunk: what's drawn, built and dropped as one */
export const CHUNK_SIZE = 16

/** At full clumping: how far a blade is drawn towards its clump's centre (of the way), and leans out from it */
const CLUMP_PULL = 0.15
const CLUMP_LEAN = 0.35
/** A blade with a head: how thin its stem is, of a blade's width, and how far a full droop leans it */
const STEM_WIDTH = 0.45
const HEAD_DROOP = 0.7

/** A 0 – 1 of a clump cell's own, the `k`th, for the layer's seed */
function cellRandom(ix: number, iz: number, seed: number, k: number): number {
  return latticeHash(ix + LATTICE_SHIFT, iz + LATTICE_SHIFT, seed * 8 + k) / 0x100000000
}

/** A clump: its centre (world x, z), its cell, and its own way, tallness and shade, 0 – 1 */
export interface Clump {
  x: number
  z: number
  ix: number
  iz: number
  turn: number
  tall: number
  shade: number
}

/** Clump cell (`ix`, `iz`) of `size` m cells, for `seed` */
function clumpCell(ix: number, iz: number, size: number, seed: number): Clump {
  return {
    x: (ix + cellRandom(ix, iz, seed, 0)) * size,
    z: (iz + cellRandom(ix, iz, seed, 1)) * size,
    ix,
    iz,
    turn: cellRandom(ix, iz, seed, 2),
    tall: cellRandom(ix, iz, seed, 3),
    shade: cellRandom(ix, iz, seed, 4),
  }
}

/**
 * The clump a world point is in: the nearest of the centres scattered one in each `size` m square (a Voronoi cell),
 * the same for every layer and chunk with the same seed, so clumps carry on over their edges
 */
export function nearestClump(x: number, z: number, size: number, seed: number): Clump {
  const cx = Math.floor(x / size)
  const cz = Math.floor(z / size)
  let best: Clump | undefined
  let bestDistance = Infinity
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const clump = clumpCell(cx + dx, cz + dz, size, seed)
      const distance = (clump.x - x) ** 2 + (clump.z - z) ** 2
      if (distance < bestDistance) {
        bestDistance = distance
        best = clump
      }
    }
  }
  return best!
}

/**
 * The clumps over a world rectangle, worked out once: as nearestClump, for a chunk's thousands of blades, each of
 * which would otherwise work out the nine cells around it again
 */
export class ClumpGrid {
  private readonly ix0: number
  private readonly iz0: number
  private readonly columns: number
  private readonly clumps: Clump[] = []

  constructor(minX: number, minZ: number, maxX: number, maxZ: number, private readonly size: number, seed: number) {
    this.ix0 = Math.floor(minX / size) - 1
    this.iz0 = Math.floor(minZ / size) - 1
    const ix1 = Math.floor(maxX / size) + 1
    const iz1 = Math.floor(maxZ / size) + 1
    this.columns = ix1 - this.ix0 + 1
    for (let iz = this.iz0; iz <= iz1; iz++) {
      for (let ix = this.ix0; ix <= ix1; ix++)
        this.clumps.push(clumpCell(ix, iz, size, seed))
    }
  }

  /** The clump world (x, z) is in: a point within the rectangle it was made over */
  nearest(x: number, z: number): Clump {
    const cx = Math.floor(x / this.size) - this.ix0
    const cz = Math.floor(z / this.size) - this.iz0
    let best = this.clumps[cz * this.columns + cx]!
    let bestDistance = Infinity
    for (let dz = -1; dz <= 1; dz++) {
      const row = (cz + dz) * this.columns
      for (let dx = -1; dx <= 1; dx++) {
        const clump = this.clumps[row + cx + dx]!
        const distance = (clump.x - x) ** 2 + (clump.z - z) ** 2
        if (distance < bestDistance) {
          bestDistance = distance
          best = clump
        }
      }
    }
    return best
  }
}

export interface BladeChunk {
  count: number
  /** x, y, z of each blade's root, world space */
  offsets: Float32Array
  /** Turn about y (rad), height (m), width (m), a random 0 – 1 of its own */
  params: Float32Array
  /** Its lean at rest (x, z: the way and how far, 0 – about 0.6), its shade 0 – 1 (its clump's, mostly), its type */
  clumps: Float32Array
  /** The blades carrying a head, by its shape: their indices */
  spikes: Uint32Array
  flowers: Uint32Array
  /** World bounds of the roots: min x, y, z, max x, y, z */
  bounds: [number, number, number, number, number, number]
}

/** How far (in cells) a blade looks around its root for its type: types blend into each other over their edges */
const TYPE_BLEND = 1.5

/**
 * The blades of chunk (`cx`, `cz`) of a layer whose centre is at world `origin`. `ground` gives the ground's height at
 * a world point, undefined where there is none: the blade then stands at the layer's height. null: nothing grows there.
 * `typeMap` says which of the layer's types grows where: without one, the first everywhere
 */
export function buildBladeChunk(
  map: DensityMap,
  props: Pick<GrassProps, 'size' | 'bladesPerSquareMeter' | 'seed' | 'types'>,
  cx: number,
  cz: number,
  origin: { x: number, y: number, z: number },
  ground?: (x: number, z: number) => number | undefined | null,
  typeMap?: TypeMap,
): BladeChunk {
  const half = props.size / 2
  const x0 = -half + cx * CHUNK_SIZE
  const z0 = -half + cz * CHUNK_SIZE
  const width = Math.min(CHUNK_SIZE, half - x0)
  const depth = Math.min(CHUNK_SIZE, half - z0)
  const tries = Math.max(0, Math.round(props.bladesPerSquareMeter * width * depth))
  const random = seededRandom(((props.seed * 73856093) ^ (cx * 19349663) ^ (cz * 83492791)) >>> 0)
  const offsets = new Float32Array(tries * 3)
  const params = new Float32Array(tries * 4)
  const clumps = new Float32Array(tries * 4)
  const spikes: number[] = []
  const flowers: number[] = []
  const bounds: BladeChunk['bounds'] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ]
  // Each type's clumps over the chunk, worked out the first time a blade of it asks
  const clumpGrids: (ClumpGrid | undefined)[] = []
  const blend = typeMap
    ? typeMap.size / typeMap.resolution * TYPE_BLEND
    : 0
  let count = 0
  for (let i = 0; i < tries; i++) {
    const lx = x0 + random() * width
    const lz = z0 + random() * depth
    const keep = random()
    const turn = random()
    const tall = random()
    const own = random()
    const density = map.sample(lx, lz)
    if (density <= 0)
      continue
    // Its type: the type map's a little way off its root, so where two meet their blades mix
    const typeIndex = typeMap
      ? typeMap.sample(lx + (turn - 0.5) * blend, lz + (tall - 0.5) * blend)
      : 0
    const type = props.types[typeIndex] ?? props.types[0]!
    const index = props.types[typeIndex]
      ? typeIndex
      : 0
    if (keep >= density * type.density)
      continue
    const clumping = type.clumpSize > 0
      ? type.clumping
      : 0
    // Each type its own clumps
    const seed = props.seed + index * 7919
    let x = origin.x + lx
    let z = origin.z + lz
    // Without clumps: turned and leaning its own way, as tall and as dark as it comes
    let angle = turn * Math.PI * 2
    let tallness = tall
    let shade = own
    const ownLean = (own - 0.5) * 0.5 * type.lean
    let leanX = Math.cos(own * Math.PI * 2) * ownLean
    let leanZ = Math.sin(own * Math.PI * 2) * ownLean
    if (clumping > 0) {
      // In a clump: drawn in towards its centre, mostly as tall, as dark and turned as its clump, leaning out from
      // the centre the further out it stands, as a tuft does. Free to cross the chunk's edge: held at it, blades
      // would line up along it
      clumpGrids[index] ??= new ClumpGrid(origin.x + x0, origin.z + z0, origin.x + x0 + width, origin.z + z0 + depth, type.clumpSize, seed)
      const clump = clumpGrids[index].nearest(x, z)
      const dx = x - clump.x
      const dz = z - clump.z
      x -= dx * CLUMP_PULL * clumping
      z -= dz * CLUMP_PULL * clumping
      const clumpTurn = clump.turn * Math.PI * 2
      angle = clumpTurn + (turn - 0.5) * Math.PI * 2 * (1 - 0.8 * clumping)
      tallness = tall + (clump.tall - tall) * clumping * 0.8
      shade = own + (clump.shade - own) * clumping * 0.8
      const distance = Math.hypot(dx, dz)
      if (distance > 1e-4) {
        const out = CLUMP_LEAN * clumping * (0.5 + type.lean) * Math.min(1, distance / type.clumpSize)
        leanX = leanX * (1 - clumping) + dx / distance * out
        leanZ = leanZ * (1 - clumping) + dz / distance * out
      }
    }
    const ground_ = ground?.(x, z)
    // null: no grass here (under water)
    if (ground_ === null)
      continue
    // A head on it: as random as its others, from them. A thin stem, bowed over the way it leans
    const headed = type.seedHeads > 0 && (own * 7919.31 + tall * 104.729) % 1 < type.seedHeads
    if (headed) {
      const lean = Math.hypot(leanX, leanZ)
      const [wayX, wayZ] = lean > 1e-4
        ? [leanX / lean, leanZ / lean]
        : [
            Math.cos(own * Math.PI * 2),
            Math.sin(own * Math.PI * 2),
          ]
      leanX += wayX * type.headDroop * HEAD_DROOP
      leanZ += wayZ * type.headDroop * HEAD_DROOP
      ;(type.headShape === 'flower'
        ? flowers
        : spikes).push(count)
    }
    const y = ground_ ?? origin.y
    const [minHeight, maxHeight] = type.height
    offsets[count * 3] = x
    offsets[count * 3 + 1] = y
    offsets[count * 3 + 2] = z
    // Thinner grass is shorter too
    params[count * 4] = angle
    params[count * 4 + 1] = (minHeight + (maxHeight - minHeight) * tallness) * (0.55 + 0.45 * density)
    params[count * 4 + 2] = type.width * (0.75 + 0.5 * own) * (headed ? STEM_WIDTH : 1)
    params[count * 4 + 3] = own
    clumps[count * 4] = leanX
    clumps[count * 4 + 1] = leanZ
    clumps[count * 4 + 2] = shade
    clumps[count * 4 + 3] = index
    bounds[0] = Math.min(bounds[0], x)
    bounds[1] = Math.min(bounds[1], y)
    bounds[2] = Math.min(bounds[2], z)
    bounds[3] = Math.max(bounds[3], x)
    bounds[4] = Math.max(bounds[4], y)
    bounds[5] = Math.max(bounds[5], z)
    count++
  }
  return {
    count,
    offsets: offsets.subarray(0, count * 3),
    params: params.subarray(0, count * 4),
    clumps: clumps.subarray(0, count * 4),
    spikes: new Uint32Array(spikes),
    flowers: new Uint32Array(flowers),
    bounds,
  }
}

/** How many chunks per side a layer of `size` m has */
export function chunksPerSide(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE))
}
