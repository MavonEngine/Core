import { Matrix4, Vector3 } from 'three'

/*
 * Where the sun, the moon and the stars stand, for a time of day, a day of the year and a latitude. Simplified (no
 * equation of time, the moon on the ecliptic) but right in what shows: the sun rises in the east, stands south at noon in
 * the northern hemisphere (north in the southern), its days are longer in summer, the moon is opposite it when full.
 *
 * World axes: +y up, +x east, -z north, before `north` turns them (the compass bearing of the world's -z, in degrees).
 */

const DEG = Math.PI / 180
/** The Earth's axial tilt */
const TILT = 23.44 * DEG
/** Days from one new moon to the next */
export const LUNAR_MONTH = 29.53
const _y = new Vector3(0, 1, 0)

export interface SkyTime {
  /** Hours since midnight, 0 to 24 */
  time: number
  /** 1 (1 January) to 365 */
  dayOfYear: number
  /** Degrees, + north */
  latitude: number
  /** Degrees the world's -z is turned from north, clockwise from above */
  north: number
}

/** The sun's declination (rad) on a day of the year */
function declination(day: number): number {
  return -TILT * Math.cos((2 * Math.PI / 365) * (day + 10))
}

/** A body at declination `dec` and hour angle `hourAngle` (rad), as a world direction */
function towards(dec: number, hourAngle: number, at: SkyTime, out: Vector3): Vector3 {
  const lat = at.latitude * DEG
  const east = -Math.cos(dec) * Math.sin(hourAngle)
  const north = Math.cos(lat) * Math.sin(dec) - Math.sin(lat) * Math.cos(dec) * Math.cos(hourAngle)
  const up = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle)
  out.set(east, up, -north)
  return out.applyAxisAngle(_y, -at.north * DEG).normalize()
}

/** Unit vector towards the sun */
export function sunDirection(at: SkyTime, out = new Vector3()): Vector3 {
  return towards(declination(at.dayOfYear), (at.time - 12) * 15 * DEG, at, out)
}

/** The moon's age in its month, 0 new (beside the sun) to 0.5 full (opposite) to 1 */
export function moonAge(at: SkyTime): number {
  const days = at.dayOfYear + at.time / 24
  return ((days / LUNAR_MONTH) % 1 + 1) % 1
}

/** Unit vector towards the moon: it trails the sun by its age, on the ecliptic */
export function moonDirection(at: SkyTime, out = new Vector3()): Vector3 {
  const age = moonAge(at)
  const dec = -TILT * Math.cos((2 * Math.PI / 365) * (at.dayOfYear + 10) + 2 * Math.PI * age)
  return towards(dec, ((at.time - 12) * 15 - age * 360) * DEG, at, out)
}

/**
 * The stars' turn: from world directions to the star field's own, which turns once a sidereal day around the celestial
 * pole (above the north at the latitude's height)
 */
export function starRotation(at: SkyTime, out = new Matrix4()): Matrix4 {
  const lat = at.latitude * DEG
  const pole = new Vector3(0, Math.sin(lat), -Math.cos(lat)).applyAxisAngle(_y, -at.north * DEG)
  const turns = at.time / 24 + at.dayOfYear / 365.25
  return out.makeRotationAxis(pole, -2 * Math.PI * turns)
}
