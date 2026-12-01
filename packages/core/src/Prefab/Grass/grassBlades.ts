import type { DensityMap, GrassProps } from './grassData'
import { seededRandom } from '../../Terrain/codec'

/*
 * Where a chunk's blades stand: scattered at random (the same every time for the layer's seed and the chunk), kept as
 * often as the density says, on the ground below them. In world space, so the blades are drawn without a transform.
 */

/** Metres per side of a chunk: what's drawn, built and dropped as one */
export const CHUNK_SIZE = 16

export interface BladeChunk {
  count: number
  /** x, y, z of each blade's root, world space */
  offsets: Float32Array
  /** Turn about y (rad), height (m), width (m), a random 0 – 1 of its own */
  params: Float32Array
  /** World bounds of the roots: min x, y, z, max x, y, z */
  bounds: [number, number, number, number, number, number]
}

/**
 * The blades of chunk (`cx`, `cz`) of a layer whose centre is at world `origin`. `ground` gives the ground's height at
 * a world point, undefined where there is none: the blade then stands at the layer's height. null: nothing grows there
 */
export function buildBladeChunk(
  map: DensityMap,
  props: Pick<GrassProps, 'size' | 'bladesPerSquareMeter' | 'height' | 'width' | 'seed'>,
  cx: number,
  cz: number,
  origin: { x: number, y: number, z: number },
  ground?: (x: number, z: number) => number | undefined | null,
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
  const bounds: BladeChunk['bounds'] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ]
  const [minHeight, maxHeight] = props.height
  let count = 0
  for (let i = 0; i < tries; i++) {
    const lx = x0 + random() * width
    const lz = z0 + random() * depth
    const keep = random()
    const turn = random()
    const tall = random()
    const own = random()
    const density = map.sample(lx, lz)
    if (density <= 0 || keep >= density)
      continue
    const x = origin.x + lx
    const z = origin.z + lz
    const ground_ = ground?.(x, z)
    // null: no grass here (under water)
    if (ground_ === null)
      continue
    const y = ground_ ?? origin.y
    offsets[count * 3] = x
    offsets[count * 3 + 1] = y
    offsets[count * 3 + 2] = z
    // Thinner grass is shorter too
    params[count * 4] = turn * Math.PI * 2
    params[count * 4 + 1] = (minHeight + (maxHeight - minHeight) * tall) * (0.55 + 0.45 * density)
    params[count * 4 + 2] = props.width * (0.75 + 0.5 * own)
    params[count * 4 + 3] = own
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
    bounds,
  }
}

/** How many chunks per side a layer of `size` m has */
export function chunksPerSide(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE))
}
