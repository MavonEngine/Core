/*
 * The wind from place to place: layered gradient (Perlin-style) noise over the ground and time scales and turns the
 * Wind's velocity,
 * so some places get stronger gusts and others are sheltered, the patches drifting downwind and changing shape as they
 * go. The same on the CPU (skyState.windAt, the server's too) and the GPU (windFieldNode, the grass), from the same
 * state, so what the grass shows is what game code gets.
 */

/** The field's shape: its patches' size, how fast they change, how fast they drift against the wind */
export const WIND_FIELD = {
  /** Patches about this many metres across */
  size: 32,
  /** Octaves: frequency and weight against the first */
  octaves: [
    [1, 1],
    [2.13, 0.5],
    [4.37, 0.25],
  ] as [number, number][],
  /** How fast the patches change shape (noise units a second) */
  evolve: 0.12,
  /** How fast they drift, against the wind's speed */
  travel: 0.7,
  /** How far the direction turns from place to place, against the Wind's veer */
  turn: 0.6,
}

const WEIGHT = WIND_FIELD.octaves.reduce((sum, [, weight]) => sum + weight, 0)

// ---- Gradient noise with an integer hash: exact on every GPU and here alike (classic Perlin's mod-289 hashing isn't:
// its float rounding picks other gradients on some GPUs). The shaders' copy is in windFieldNode.ts: change both

/** Lattice coordinates are shifted by this, so they're positive integers both here and in the shaders */
export const LATTICE_SHIFT = 1 << 20

/** A 32-bit hash of a lattice point (lowbias32-style mixing) */
export function latticeHash(ix: number, iy: number, iz: number): number {
  let h = (Math.imul(ix, 0x8DA6B343) ^ Math.imul(iy, 0xD8163841) ^ Math.imul(iz, 0xCB1AB31F)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x7FEB352D) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x846CA68B) >>> 0
  return (h ^ (h >>> 16)) >>> 0
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10)
const lerp = (a: number, b: number, t: number) => a + (b - a) * t

/** Gradient noise at (x, y, z), roughly -1 – 1, zero on the lattice: a diagonal gradient at each corner from its hash */
export function perlin3(x: number, y: number, z: number): number {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const z0 = Math.floor(z)
  const fx = x - x0
  const fy = y - y0
  const fz = z - z0
  const corner = (dx: number, dy: number, dz: number) => {
    const h = latticeHash(x0 + dx + LATTICE_SHIFT, y0 + dy + LATTICE_SHIFT, z0 + dz + LATTICE_SHIFT)
    const gx = h & 1
      ? 1
      : -1
    const gy = h & 2
      ? 1
      : -1
    const gz = h & 4
      ? 1
      : -1
    return gx * (fx - dx) + gy * (fy - dy) + gz * (fz - dz)
  }
  const u = fade(fx)
  const v = fade(fy)
  const w = fade(fz)
  const x00 = lerp(corner(0, 0, 0), corner(1, 0, 0), u)
  const x10 = lerp(corner(0, 1, 0), corner(1, 1, 0), u)
  const x01 = lerp(corner(0, 0, 1), corner(1, 0, 1), u)
  const x11 = lerp(corner(0, 1, 1), corner(1, 1, 1), u)
  return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w) * 0.7
}

/** Layered noise at a point of the field (in patches) and time (in noise units), roughly -1 – 1. `seed` shifts it */
export function windFbm(px: number, pz: number, t: number, seed: number): number {
  let sum = 0
  for (const [frequency, weight] of WIND_FIELD.octaves)
    sum += perlin3(px * frequency + seed, pz * frequency - seed, t + seed * 1.7) * weight
  return sum / WEIGHT
}

/**
 * The field at world (x, z): how much the wind is scaled there (`strength`, about 0.1 – 2.2) and turned (`turn`,
 * radians). `drift` is how far the air has moved (skyState.windOffset, the opposite of the way it went), `time` the
 * wind's clock, `gustiness` and `veer` (degrees) the Wind's
 */
export function windFieldAt(x: number, z: number, drift: { x: number, z: number }, time: number, gustiness: number, veer: number): { strength: number, turn: number } {
  const px = (x + drift.x * WIND_FIELD.travel) / WIND_FIELD.size
  const pz = (z + drift.z * WIND_FIELD.travel) / WIND_FIELD.size
  const t = time * WIND_FIELD.evolve
  const strength = Math.min(2.2, Math.max(0.1, 1 + gustiness * 1.6 * windFbm(px, pz, t, 0)))
  const turn = (veer * Math.PI / 180) * WIND_FIELD.turn * windFbm(px, pz, t, 31.7)
  return { strength, turn }
}
