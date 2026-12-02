import { BufferAttribute, BufferGeometry } from 'three'

/** Vertices around each ring */
export const RING_SEGMENTS = 192
/** Each ring's step out, against its radius, once the rings are past `spacing` apart around: about square cells */
export const RING_GROWTH = (2 * Math.PI) / RING_SEGMENTS

/**
 * The water's mesh: rings around a centre (kept under the camera), `spacing` m apart near it and further apart the
 * further out, so the surface is as fine as it needs to be where it's seen up close and costs little far away, out to
 * `maxRadius`. One mesh, so there are no seams between levels of detail. The shader clips it to the water's extent
 */
export function waterRingGeometry(spacing: number, maxRadius: number): BufferGeometry {
  const radii: number[] = []
  for (let r = spacing; r < maxRadius; r += Math.max(spacing, r * RING_GROWTH))
    radii.push(r)
  radii.push(maxRadius)

  const positions = new Float32Array((1 + radii.length * RING_SEGMENTS) * 3)
  for (let ring = 0; ring < radii.length; ring++) {
    const r = radii[ring]!
    for (let s = 0; s < RING_SEGMENTS; s++) {
      const a = s / RING_SEGMENTS * Math.PI * 2
      const i = (1 + ring * RING_SEGMENTS + s) * 3
      positions[i] = Math.cos(a) * r
      positions[i + 2] = Math.sin(a) * r
    }
  }

  const index: number[] = []
  // The centre's fan
  for (let s = 0; s < RING_SEGMENTS; s++)
    index.push(0, 1 + (s + 1) % RING_SEGMENTS, 1 + s)
  for (let ring = 0; ring < radii.length - 1; ring++) {
    const inner = 1 + ring * RING_SEGMENTS
    const outer = inner + RING_SEGMENTS
    for (let s = 0; s < RING_SEGMENTS; s++) {
      const next = (s + 1) % RING_SEGMENTS
      index.push(inner + s, inner + next, outer + s, inner + next, outer + next, outer + s)
    }
  }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setIndex(index)
  return geometry
}

/** About how far apart the ring mesh's vertices are at `distance` m from its centre */
export function ringSpacingAt(distance: number, spacing: number): number {
  return Math.max(spacing, distance * RING_GROWTH)
}
