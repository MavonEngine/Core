import type { Vector3 } from 'three'
import type { CloudCellMap } from './cloudCells'
import type { CloudLayer } from './skyState'
import { cellHeightsShare, sampleCells } from './cloudCells'

/*
 * The clouds' noise and their density on the CPU, the same on the server and the client: the client's shaders read
 * the same noise as a 3D texture, so a point is inside a cloud here exactly where one is drawn.
 */

export const NOISE_SIZE = 64
/** Extinction per metre at density 1 */
export const SIGMA = 0.02
/** Flat mode: one sheet at mid-layer, treated as this thick (m) */
export const FLAT_THICKNESS = 150

/** Tileable 3D Worley noise, 3 octaves, inverted (1 = inside a blob), NOISE_SIZE³ bytes */
function worley(size: number): Uint8Array {
  const data = new Uint8Array(size ** 3)
  const octave = (cells: number, seed: number) => {
    let s = seed
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647)
    const pts = new Float32Array(cells ** 3 * 3)
    for (let i = 0; i < pts.length; i++)
      pts[i] = rnd()
    const out = new Float32Array(size ** 3)
    const cs = size / cells
    for (let z = 0; z < size; z++) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const cx = Math.floor(x / cs)
          const cy = Math.floor(y / cs)
          const cz = Math.floor(z / cs)
          let best = 9
          for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const nx = cx + dx
                const ny = cy + dy
                const nz = cz + dz
                const k = ((((nz + cells) % cells) * cells + ((ny + cells) % cells)) * cells + ((nx + cells) % cells)) * 3
                const px = (nx + pts[k]!) * cs - x
                const py = (ny + pts[k + 1]!) * cs - y
                const pz = (nz + pts[k + 2]!) * cs - z
                best = Math.min(best, (px * px + py * py + pz * pz) / (cs * cs))
              }
            }
          }
          out[(z * size + y) * size + x] = 1 - Math.min(1, Math.sqrt(best))
        }
      }
    }
    return out
  }
  const o1 = octave(4, 7)
  const o2 = octave(8, 13)
  const o3 = octave(16, 29)
  for (let i = 0; i < data.length; i++)
    data[i] = Math.round(255 * (o1[i]! * 0.625 + o2[i]! * 0.25 + o3[i]! * 0.125))
  return data
}

let noise: Uint8Array | undefined

/** The noise, made the first time it's asked for (it takes a moment) */
export function cloudNoise(): Uint8Array {
  noise ??= worley(NOISE_SIZE)
  return noise
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
function smooth(a: number, b: number, v: number) {
  const t = clamp((v - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}
const remap = (v: number, a: number, b: number, c: number, d: number) => c + (v - a) / (b - a) * (d - c)

/** The noise at (sx, sy, sz) in repeats, as the GPU reads it: texel centres, wrapped, trilinear */
function sample(data: Uint8Array, sx: number, sy: number, sz: number): number {
  const n = NOISE_SIZE
  const at = (x: number, y: number, z: number) => data[(((z % n + n) % n) * n + ((y % n + n) % n)) * n + ((x % n + n) % n)]!
  const fx = sx * n - 0.5
  const fy = sy * n - 0.5
  const fz = sz * n - 0.5
  const x = Math.floor(fx)
  const y = Math.floor(fy)
  const z = Math.floor(fz)
  const tx = fx - x
  const ty = fy - y
  const tz = fz - z
  const plane = (k: number) => lerp(lerp(at(x, y, k), at(x + 1, y, k), tx), lerp(at(x, y + 1, k), at(x + 1, y + 1, k), tx), ty)
  return lerp(plane(z), plane(z + 1), tz) / 255
}

/** Where a layer's clouds can be (m), its variation included, and its cells' (cloudCells.ts) if it has any */
export function cloudSlab(layer: CloudLayer, cells?: CloudCellMap): { bottom: number, top: number } {
  const bottom = layer.base - layer.variation
  const top = layer.top + layer.variation * 0.5
  return cells && cells.high > cells.low + 1
    ? {
        bottom: Math.min(bottom, cells.low),
        top: Math.max(top, cells.high),
      }
    : { bottom, top }
}

/** The flat sheet's height (m) */
export function flatHeight(layer: CloudLayer): number {
  return (layer.base + layer.top) / 2
}

/**
 * The layer's density at `p` (0..1), with the air having moved it by `windOffset` and its shapes changed for `time` s,
 * its coverage raised where the game wants clouds (`cells`, cloudCells.ts). Mirrors the shaders' density (Clouds):
 * change one, change both
 */
export function cloudDensityAt(p: Vector3, layer: CloudLayer, windOffset: Vector3, time: number, cells?: CloudCellMap): number {
  if (layer.mode === 'off')
    return 0
  const data = cloudNoise()
  const qx = p.x + windOffset.x
  const qz = p.z + windOffset.z
  const own = clamp(remap(sample(data, qx / 16000, qz / 16000, 0.37), 0.25, 0.75, 0, 1), 0, 1) * layer.coverage * 1.6
  const cell = sampleCells(cells, p.x, p.z)
  const coverage = Math.max(own, cell.coverage)
  if (coverage <= 0)
    return 0
  const detailAt = (qy: number) => sample(data, qx / 380 + time * 0.00005, qy / 380 + time * 0.00005, qz / 380 + time * 0.00005)
  if (layer.mode === 'flat') {
    const height = flatHeight(layer)
    if (Math.abs(p.y - height) > FLAT_THICKNESS / 2)
      return 0
    const qy = height + windOffset.y
    const d = remap(sample(data, qx / 1800, qy / 1800, qz / 1800), 1 - coverage, 1, 0, 1)
    if (d <= 0)
      return 0
    return clamp((d - (1 - detailAt(qy)) * 0.22) * 3, 0, 1)
  }
  const qy = p.y + windOffset.y
  // a cell's own base and top where it has them (a cumulus on its thermal), the layer's elsewhere
  const m = cellHeightsShare(cell)
  const base = layer.base + (cell.base - layer.base) * m
  const top = Math.max(layer.top + (cell.top - layer.top) * m, base + 1)
  const shift = clamp((sample(data, qx / 2000, qz / 2000, 0.71) - 0.5) * 4, -1, 1) * layer.variation * (1 - 0.7 * m)
  const h = clamp((p.y - base - shift) / (top - base - shift * 0.5), 0, 1)
  const profile = smooth(0, 0.12, h) * (1 - smooth(0.45, 1, h))
  if (profile <= 0)
    return 0
  const shape = sample(data, qx / 1800, qy / 1800 + time * 0.00002, qz / 1800)
  let d = remap(shape * profile, 1 - coverage, 1, 0, 1)
  if (d <= 0)
    return 0
  d -= (1 - detailAt(qy)) * 0.22 * (1 - h * 0.5)
  return clamp(d * 3, 0, 1)
}

/** How much light gets through the layer from `origin` along `dir` (0..1), marched in `steps` out to `maxDistance` */
export function cloudTransmittance(origin: Vector3, dir: Vector3, layer: CloudLayer, windOffset: Vector3, time: number, maxDistance = 15000, steps = 24, cells?: CloudCellMap): number {
  if (layer.mode === 'off' || Math.abs(dir.y) < 1e-3)
    return 1
  const { bottom, top } = cloudSlab(layer, cells)
  const t0 = Math.max(Math.min((bottom - origin.y) / dir.y, (top - origin.y) / dir.y), 0)
  const t1 = Math.min(Math.max((bottom - origin.y) / dir.y, (top - origin.y) / dir.y), maxDistance)
  if (t1 <= t0)
    return 1
  const dt = (t1 - t0) / steps
  const p = origin.clone()
  let depth = 0
  for (let i = 0; i < steps; i++)
    depth += cloudDensityAt(p.copy(origin).addScaledVector(dir, t0 + (i + 0.5) * dt), layer, windOffset, time, cells) * dt
  return Math.exp(-depth * SIGMA)
}
