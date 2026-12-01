import type { Vector3 } from 'three'

/*
 * Where particles hit the physics world, for the physics debug view: particles aren't bodies or colliders, they cast
 * rays through the world, so Rapier has nothing of theirs to draw. Each hit is drawn for a moment as a short line
 * along the surface's normal.
 */

/** How long a hit is shown (s) */
const SHOWN_FOR = 1
/** How long its line is (m) */
const LENGTH = 0.3
/** The most hits kept: the oldest go first */
const MOST = 512
/** Orange, apart from the colliders' own colors */
const COLOR = [1, 0.55, 0.1, 1]

interface Contact { x: number, y: number, z: number, nx: number, ny: number, nz: number, at: number }

const contacts: Contact[] = []

function now() {
  return performance.now() / 1000
}

/** A particle hit the world at `point`, on a surface facing `normal` (unit length). Both in world space */
export function recordParticleContact(point: Vector3, normal: Vector3): void {
  if (contacts.length >= MOST)
    contacts.shift()
  contacts.push({
    x: point.x,
    y: point.y,
    z: point.z,
    nx: normal.x,
    ny: normal.y,
    nz: normal.z,
    at: now(),
  })
}

/** The recent hits as line segments, in the shape of Rapier's `debugRender()`: 2 points and 2 RGBA colors each */
export function particleContactLines(): { vertices: Float32Array, colors: Float32Array } {
  const since = now() - SHOWN_FOR
  while (contacts.length && contacts[0].at < since)
    contacts.shift()

  const vertices = new Float32Array(contacts.length * 6)
  const colors = new Float32Array(contacts.length * 8)
  contacts.forEach((c, i) => {
    vertices.set([
      c.x,
      c.y,
      c.z,
      c.x + c.nx * LENGTH,
      c.y + c.ny * LENGTH,
      c.z + c.nz * LENGTH,
    ], i * 6)
    colors.set(COLOR, i * 8)
    colors.set(COLOR, i * 8 + 4)
  })
  return { vertices, colors }
}

/** For tests */
export function _clearParticleContacts(): void {
  contacts.length = 0
}
