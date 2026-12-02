import type { DensityMap } from '../Grass/grassData'
import type { VegetationEntry } from './vegetationGroupData'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { seededRandom } from '../../Terrain/codec'
import { vegetationEntriesFrom } from './vegetationGroupData'

/*
 * Foliage: the models of a vegetation group grown over a square as thick as its density map says, painted with the
 * Vegetation brushes like grass. Its props, and where its models stand.
 */

export const FOLIAGE_TYPE = 'prefab:Foliage'

export interface FoliageProps {
  /** The vegetation group it was painted with: the editor applies the group's changes to it */
  group: string
  /** The models it grows, each with how (a copy of the group's) */
  entries: VegetationEntry[]
  /** The square it covers (m), centred on its position */
  size: number
  /** Metres per cell of the density map */
  cellSize: number
  /** Where the models fall: change it for another arrangement of the same density */
  seed: number
  /** The density map, encoded; none when it is empty */
  density?: string
}

export const FOLIAGE_DEFAULTS: FoliageProps = {
  group: '',
  entries: [],
  size: 64,
  cellSize: 1,
  seed: 1,
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, v))
    : fallback
}

export function foliagePropsFrom(props?: Record<string, unknown>): FoliageProps {
  const d = FOLIAGE_DEFAULTS
  return {
    group: typeof props?.group === 'string'
      ? props.group
      : d.group,
    entries: vegetationEntriesFrom(props?.entries),
    size: num(props?.size, d.size, 1, 4096),
    cellSize: num(props?.cellSize, d.cellSize, 0.1, 8),
    seed: num(props?.seed, d.seed, 0, 1e9),
    ...(typeof props?.density === 'string'
      ? { density: props.density }
      : {}),
  }
}

/** A number of an entry's own, from its model's name, so its models don't stand where another's do */
export function entrySalt(model: string): number {
  let h = 0x811C9DC5
  for (let i = 0; i < model.length; i++)
    h = Math.imul(h ^ model.charCodeAt(i), 0x01000193)
  return h >>> 0
}

/** Metres per side of a chunk: what's drawn, built and dropped as one */
export const FOLIAGE_CHUNK = 32

/** How many chunks per side a layer of `size` m has */
export function foliageChunksPerSide(size: number): number {
  return Math.max(1, Math.ceil(size / FOLIAGE_CHUNK))
}

export interface FoliageChunk {
  count: number
  /** Each model's matrix in the world, 16 floats each, in a random order (so the first ones are a fair share) */
  matrices: Float32Array
}

const _position = new Vector3()
const _scale = new Vector3()
const _up = new Vector3(0, 1, 0)
const _normal = new Vector3()
const _tilt = new Quaternion()
const _yaw = new Quaternion()
const _matrix = new Matrix4()

/**
 * Where `entry`'s models stand in chunk (`cx`, `cz`) of a layer whose centre is at world `origin`: scattered at random (the same every
 * time for the seed and the chunk), kept as often as the density says. `ground` gives the ground's height at a world
 * point, undefined where there is none (they then stand at the layer's height), null where nothing grows (under water)
 */
export function buildFoliageChunk(
  map: DensityMap,
  props: Pick<FoliageProps, 'size' | 'seed'>,
  entry: Pick<VegetationEntry, 'countPer100m2' | 'scale' | 'randomYaw' | 'alignToNormal' | 'slope' | 'sink'>,
  /** Each model falls its own way: a number of its own, see `entrySalt` */
  salt: number,
  cx: number,
  cz: number,
  origin: { x: number, y: number, z: number },
  ground?: (x: number, z: number) => number | undefined | null,
): FoliageChunk {
  const half = props.size / 2
  const x0 = -half + cx * FOLIAGE_CHUNK
  const z0 = -half + cz * FOLIAGE_CHUNK
  const width = Math.min(FOLIAGE_CHUNK, half - x0)
  const depth = Math.min(FOLIAGE_CHUNK, half - z0)
  const tries = Math.max(0, Math.round(entry.countPer100m2 * width * depth / 100))
  const random = seededRandom(((props.seed * 73856093) ^ (cx * 19349663) ^ (cz * 83492791) ^ salt) >>> 0)
  const matrices = new Float32Array(tries * 16)
  const heightAt = (x: number, z: number) => {
    const y = ground?.(x, z)
    return y === null
      ? null
      : y ?? origin.y
  }
  let count = 0
  for (let i = 0; i < tries; i++) {
    const lx = x0 + random() * width
    const lz = z0 + random() * depth
    const keep = random()
    const turn = random()
    const size = random()
    const density = map.sample(lx, lz)
    if (density <= 0 || keep >= density)
      continue
    const x = origin.x + lx
    const z = origin.z + lz
    const y = heightAt(x, z)
    if (y === null)
      continue

    // The ground's slope here, for the slope filter and for leaning with it
    _normal.set(0, 1, 0)
    if (ground) {
      const e = 0.5
      const hx0 = heightAt(x - e, z) ?? y
      const hx1 = heightAt(x + e, z) ?? y
      const hz0 = heightAt(x, z - e) ?? y
      const hz1 = heightAt(x, z + e) ?? y
      _normal.set(hx0 - hx1, 2 * e, hz0 - hz1).normalize()
    }
    const slope = Math.acos(Math.min(1, _normal.y)) * 180 / Math.PI
    if (slope < entry.slope[0] || slope > entry.slope[1])
      continue
    _tilt.identity()
    if (entry.alignToNormal > 0) {
      _tilt.setFromUnitVectors(_up, _normal)
      _tilt.slerp(_yaw.identity(), 1 - entry.alignToNormal)
    }
    _yaw.setFromAxisAngle(_up, entry.randomYaw
      ? turn * Math.PI * 2
      : 0)
    // Thinner foliage is smaller too
    const s = (entry.scale[0] + (entry.scale[1] - entry.scale[0]) * size) * (0.7 + 0.3 * density)
    _position.set(x, y - entry.sink, z)
    _scale.set(s, s, s)
    _matrix.compose(_position, _tilt.multiply(_yaw), _scale)
    _matrix.toArray(matrices, count * 16)
    count++
  }
  return {
    count,
    matrices: matrices.subarray(0, count * 16),
  }
}
