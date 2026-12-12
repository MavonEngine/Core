/*
 * Cloud cells: places the game wants clouds, whatever the layer's own coverage there (cumulus over thermals, a cap on a
 * peak), and as high as it wants them (a cumulus forms where its thermal tops out, and towers over the layer). They're
 * drawn into a small map over the world, which the shaders (Clouds) and the CPU (cloudDensityAt) both read, so a point
 * is inside a cell's cloud exactly where one is drawn. Without three.js, for the server too.
 */

/** A place a cloud forms: its middle (m, world space: the wind doesn't carry it, the game moves it), how wide, how much */
export interface CloudCell {
  x: number
  z: number
  /** Its radius (m): full coverage out to CORE of it, none past it */
  radius: number
  /** The coverage it brings, 0..1: like the layer's, 0.5 scattered cumulus, 1 a solid cloud */
  strength: number
  /** Its cloud's base and top (m), the layer's (with its variation) if not given: a cumulus can stand above the layer */
  base?: number
  top?: number
}

/**
 * The cells drawn into a square of SIZE² texels, `extent` m a side from (x0, z0). Each texel holds 4 values: the
 * coverage; the cells' own base and top, as shares of `low`..`high` times the weight; and that weight (1 inside a cell
 * with its own heights): so blended between texels, base = mix(low, high, b / w) stays a cell's, not halfway to 0
 */
export interface CloudCellMap {
  data: Float32Array
  x0: number
  z0: number
  extent: number
  /** the range the cells' bases and tops are given in (m) */
  low: number
  high: number
}

/** What the map says at a point: coverage, and the cloud's own base and top there, if a cell gives them */
export interface CellSample {
  coverage: number
  /** How much the cells' own heights hold here (0: the layer's) */
  weight: number
  base: number
  top: number
}

/** The map's texels a side */
export const CELL_MAP_SIZE = 128
/** The cells' heights' range goes in steps of this (m) */
const HEIGHT_STEP = 500
/** The map's texel sizes go in steps of this factor (m: 1, 1.25, 1.56 ...) */
const EXTENT_STEP = 1.25
/** A cell's coverage is full out to this share of its radius, then falls off to none at its edge */
const CORE = 0.35

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
function smooth(a: number, b: number, v: number) {
  const t = clamp((v - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}

/** A cell's coverage at `d` m from its middle */
export function cellCoverage(cell: CloudCell, d: number): number {
  return clamp(cell.strength, 0, 1) * (1 - smooth(CORE, 1, d / Math.max(cell.radius, 1)))
}

/**
 * The cells drawn into a map round them all (each texel the strongest cell's there), with a texel of nothing round its
 * edge, so a lookup clamped to the edge is nothing outside it. Undefined for no cells
 */
export function cloudCellMap(cells: readonly CloudCell[]): CloudCellMap | undefined {
  const live = cells.filter(c => c.strength > 0 && c.radius > 0)
  if (!live.length)
    return undefined
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  let low = Infinity
  let high = -Infinity
  for (const c of live) {
    minX = Math.min(minX, c.x - c.radius)
    maxX = Math.max(maxX, c.x + c.radius)
    minZ = Math.min(minZ, c.z - c.radius)
    maxZ = Math.max(maxZ, c.z + c.radius)
    if (c.base !== undefined && c.top !== undefined) {
      low = Math.min(low, c.base)
      high = Math.max(high, c.top)
    }
  }
  if (!(high > low)) {
    low = 0
    high = 1
  }
  else {
    // in whole HEIGHT_STEPs: the range sets the clouds' slab (cloudSlab), the march's and the shadows' bounds, so a
    // cumulus a little taller each time mustn't move them (every cloud would be sampled elsewhere: they'd flicker)
    low = Math.floor(low / HEIGHT_STEP) * HEIGHT_STEP
    high = Math.ceil(high / HEIGHT_STEP) * HEIGHT_STEP
  }
  const n = CELL_MAP_SIZE
  // the cells' square, and a texel more each side, on a grid that holds still: its texel a whole step of EXTENT_STEP
  // (so it changes only when the cells spread much further or draw in), its corner on whole texels. Remade round
  // cells that hardly moved, a map fitted to them exactly would shift its texels under them: their edges would jump
  const inner = Math.max(maxX - minX, maxZ - minZ, 1)
  const texel = EXTENT_STEP ** Math.ceil(Math.log(inner / (n - 4)) / Math.log(EXTENT_STEP))
  const extent = texel * n
  const x0 = (Math.floor(minX / texel) - 1) * texel
  const z0 = (Math.floor(minZ / texel) - 1) * texel
  const data = new Float32Array(n * n * 4)
  for (const c of live) {
    const own = c.base !== undefined && c.top !== undefined
    const b = own
      ? (c.base! - low) / (high - low)
      : 0
    const t = own
      ? (Math.max(c.top!, c.base! + 1) - low) / (high - low)
      : 0
    const i0 = Math.max(1, Math.floor((c.x - c.radius - x0) / texel))
    const i1 = Math.min(n - 2, Math.ceil((c.x + c.radius - x0) / texel))
    const j0 = Math.max(1, Math.floor((c.z - c.radius - z0) / texel))
    const j1 = Math.min(n - 2, Math.ceil((c.z + c.radius - z0) / texel))
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        // the texel's middle
        const d = Math.hypot(x0 + (i + 0.5) * texel - c.x, z0 + (j + 0.5) * texel - c.z)
        if (d > c.radius)
          continue
        const k = (j * n + i) * 4
        const cover = cellCoverage(c, d)
        // the strongest cell here has its way: its coverage, and its heights
        if (cover < data[k]!)
          continue
        data[k] = cover
        data[k + 1] = own ? b : 0
        data[k + 2] = own ? t : 0
        data[k + 3] = own ? 1 : 0
      }
    }
  }
  // in the steps the GPU's 8-bit texture holds, so both read the same
  for (let k = 0; k < data.length; k++)
    data[k] = Math.round(data[k]! * 255) / 255
  return { data, x0, z0, extent, low, high }
}

/** The map at (x, z), as the GPU reads it: texel centres, clamped to the edge, bilinear; nothing without a map */
export function sampleCells(map: CloudCellMap | undefined, x: number, z: number, out: CellSample = {
  coverage: 0,
  weight: 0,
  base: 0,
  top: 0,
}): CellSample {
  out.coverage = out.weight = out.base = out.top = 0
  if (!map)
    return out
  const n = CELL_MAP_SIZE
  const fx = clamp((x - map.x0) / map.extent * n - 0.5, 0, n - 1)
  const fz = clamp((z - map.z0) / map.extent * n - 0.5, 0, n - 1)
  const i = Math.min(Math.floor(fx), n - 2)
  const j = Math.min(Math.floor(fz), n - 2)
  const u = fx - i
  const v = fz - j
  const at = (a: number, b: number, c: number) => map.data[(b * n + a) * 4 + c]!
  const lerp = (c: number) => (at(i, j, c) * (1 - u) + at(i + 1, j, c) * u) * (1 - v) + (at(i, j + 1, c) * (1 - u) + at(i + 1, j + 1, c) * u) * v
  out.coverage = lerp(0)
  out.weight = lerp(3)
  if (out.weight > 1e-3) {
    out.base = map.low + (map.high - map.low) * lerp(1) / out.weight
    out.top = map.low + (map.high - map.low) * lerp(2) / out.weight
  }
  return out
}

/** The cells' coverage at (x, z): sampleCells' */
export function cloudCellsAt(map: CloudCellMap | undefined, x: number, z: number): number {
  return sampleCells(map, x, z).coverage
}

/** How much a sample's own heights replace the layer's: all of them from half a cell's weight (the GPU's the same) */
export function cellHeightsShare(s: CellSample): number {
  return clamp(s.weight * 2, 0, 1)
}
