import { BufferAttribute, BufferGeometry } from 'three'

/*
 * The shapes grass is drawn from, each instanced once per blade: the shader (grassMaterial) sizes, turns and bends
 * them along the blade
 */

/**
 * A blade: a strip `segments` high, narrowing to a point, across x (-0.5 – 0.5) and up y (0 – 1). The shader sizes,
 * turns and bends it per blade
 */
export function bladeGeometry(segments: number): BufferGeometry {
  const positions: number[] = []
  const uvs: number[] = []
  const index: number[] = []
  for (let i = 0; i < segments; i++) {
    const t = i / segments
    const w = 0.5 * (1 - t) ** 0.7
    positions.push(-w, t, 0, w, t, 0)
    uvs.push(0, t, 1, t)
  }
  positions.push(0, 1, 0)
  uvs.push(0.5, 1)
  for (let i = 0; i < segments - 1; i++) {
    const a = i * 2
    index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
  }
  const last = (segments - 1) * 2
  index.push(last, last + 1, segments * 2)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  geometry.setIndex(index)
  return geometry
}

/**
 * A spike of a head (a seed head, an ear, a cattail): two strips crossed along it, swelling from a point to a point,
 * one across x and one across z (-0.5 – 0.5), up y (0 – 1)
 */
export function spikeGeometry(segments: number): BufferGeometry {
  const positions: number[] = []
  const uvs: number[] = []
  const index: number[] = []
  for (const axis of [0, 1]) {
    const first = positions.length / 3
    for (let i = 0; i <= segments; i++) {
      const t = i / segments
      const w = 0.5 * Math.sin(Math.PI * t) ** 0.5
      if (axis === 0)
        positions.push(-w, t, 0, w, t, 0)
      else
        positions.push(0, t, -w, 0, t, w)
      uvs.push(0, t, 1, t)
    }
    for (let i = 0; i < segments; i++) {
      const a = first + i * 2
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
    }
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  geometry.setIndex(index)
  return geometry
}

/**
 * A flower: `petals` petals in a star round a middle, across x and z (radius 0.5), arching down towards their tips,
 * facing up y. Its uv's x is how far out a point is, 0 – 1, its middle out to 0.3
 */
export function flowerGeometry(petals: number): BufferGeometry {
  const positions: number[] = [0, 0.02, 0]
  const uvs: number[] = [0, 0]
  const index: number[] = []
  const ring = petals * 2
  const inner = 0.15
  for (let k = 0; k < ring; k++) {
    const a = k * Math.PI / petals
    positions.push(Math.cos(a) * inner, 0, Math.sin(a) * inner)
    uvs.push(inner * 2, 0)
  }
  for (let k = 0; k < ring; k++) {
    // Petal tips and the notches between them
    const a = k * Math.PI / petals
    const r = k % 2 === 0
      ? 0.5
      : 0.22
    positions.push(Math.cos(a) * r, -r * r * 0.6, Math.sin(a) * r)
    uvs.push(r * 2, 0)
  }
  for (let k = 0; k < ring; k++) {
    const next = (k + 1) % ring
    index.push(0, 1 + next, 1 + k)
    index.push(1 + k, 1 + next, 1 + ring + k, 1 + next, 1 + ring + next, 1 + ring + k)
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  geometry.setIndex(index)
  return geometry
}
