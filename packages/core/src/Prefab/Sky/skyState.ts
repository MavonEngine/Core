import type { CloudCell, CloudCellMap } from './cloudCells'
import type { SkyTime } from './solar'
import { MathUtils, Matrix4, Vector3 } from 'three'
import EventEmitter from '../../Utils/EventEmitter'
import { cloudCellMap } from './cloudCells'
import { moonAge, moonDirection, starRotation, sunDirection } from './solar'
import { windFieldAt } from './windField'

/*
 * The sky as game state, the same on the server and the client: the time of day (Sun), the wind (Wind) and the cloud
 * layer (Clouds). Nothing here draws: the client's prefabs read it to light and draw the scene, logic graphs read and
 * change it through their Sky nodes, and game code can use it directly.
 *
 * Who runs it:
 *   - single player, the editor: the client, on its own
 *   - with a server: the server. It sends a snapshot when a player joins, whenever it changes and every few seconds;
 *     clients carry it on between snapshots (it's deterministic: the clock moves at its rate, the gusts follow theirs)
 * Each side advances it every tick or frame with `advance()`; `authority` says whether this side decides it.
 */

/** The time of day's settings (the Sun prefab's) */
export interface ClockSettings {
  /** The time of day it starts at (h) */
  time: number
  /** Real minutes a whole day takes, 0 to hold the time */
  dayLength: number
  dayOfYear: number
  latitude: number
  north: number
}

/** The wind's settings (the Wind prefab's) */
export interface WindSettings {
  /** Mean speed (m/s) */
  speed: number
  /** The bearing it blows from (degrees): 0 from the world's -z ("north"), 90 from +x */
  from: number
  /** How much the gusts add and take away, against the mean speed */
  gustiness: number
  /** About how long a gust lasts (s) */
  gustPeriod: number
  /** How far the direction swings either way (degrees) */
  veer: number
}

/** The cloud layer, as far as the game is concerned (the Clouds prefab's) */
export interface CloudLayer {
  mode: 'volumetric' | 'flat' | 'off'
  base: number
  top: number
  coverage: number
  variation: number
}

export const CLOCK_DEFAULTS: ClockSettings = {
  time: 10,
  dayLength: 0,
  dayOfYear: 172,
  latitude: 47,
  north: 0,
}

export const WIND_DEFAULTS: WindSettings = {
  speed: 5,
  from: 270,
  gustiness: 0.3,
  gustPeriod: 8,
  veer: 10,
}

export const CLOUD_LAYER_DEFAULTS: CloudLayer = {
  mode: 'volumetric',
  base: 600,
  top: 900,
  coverage: 0.45,
  variation: 150,
}

/** The scene object type of a sky prefab (`prefab:Sun`...), on both sides */
export function skyPrefabType(name: string): string {
  return `prefab:${name}`
}

/** Everything a client needs to carry on as the server has it */
export interface SkySnapshot {
  clock?: ClockSettings
  time: number
  wind?: WindSettings
  windClock: number
  clouds?: CloudLayer
  cloudTime: number
  windOffset: [number, number, number]
}

/** The message the server sends it in */
export const SKY_STATE_EVENT = 'sky_state'

/**
 * Its events, besides `changed` (settings or the time set, not the time going by): `sunrise` and `sunset` as the sun
 * crosses the horizon, `hour` (with the hour) as the clock passes one
 */
export type SkyEvent = 'sunrise' | 'sunset' | 'hour' | 'changed'

/** Smooth, never repeating noise in -1..1 from a few incommensurate sines */
function wobble(t: number, seed: number): number {
  return (Math.sin(t * 1.0 + seed) * 0.5 + Math.sin(t * 2.31 + seed * 1.7) * 0.3 + Math.sin(t * 4.67 + seed * 2.9) * 0.2)
}

export class SkyState extends EventEmitter {
  /** The time of day's settings, while there's a Sun in the scene */
  clock?: ClockSettings
  /** The wind's, while there's a Wind */
  wind?: WindSettings
  /** The cloud layer's, while there are Clouds */
  clouds?: CloudLayer
  /** Where the game wants clouds over the layer's own (cloudCells.ts: useCloudCells), drawn into a map */
  cloudCells?: CloudCellMap
  /** Bumped with every useCloudCells, for the shaders to see the map change */
  cloudCellsVersion = 0

  /** 'local': this side decides (single player, the editor, the server). 'remote': it follows the server's snapshots */
  authority: 'local' | 'remote' = 'local'

  /** The time of day now (h) */
  time = 12
  /** Seconds the gusts have run */
  windClock = 0
  /** Seconds the clouds have changed shape for */
  cloudTime = 0
  /** How far the air has moved the clouds (m): the noise is offset against it */
  readonly windOffset = new Vector3()

  /** Towards the sun, the moon; their phase; the stars' turn, from `time`. Kept up to date by `advance()` */
  readonly sunDirection = new Vector3(0.45, 0.64, 0.62).normalize()
  readonly moonDirection = new Vector3(-0.45, -0.64, -0.62).normalize()
  moonAge = 0.5
  readonly starRotation = new Matrix4()
  /** 1 by day, 0 at night */
  daylight = 1
  /** The air's velocity now (m/s) */
  readonly windVelocity = new Vector3()

  private lastHour = -1
  private lastSunUp?: boolean
  /** The server's last, for parts the scene builds after it arrived */
  private lastSnapshot?: SkySnapshot

  /**
   * The wind at world (x, z) now (m/s): the Wind's velocity, stronger or weaker and turned a little from place to place
   * (windField.ts), as the grass shows it. None without a Wind
   */
  windAt(x: number, z: number, out = new Vector3()): Vector3 {
    const w = this.wind
    if (!w)
      return out.set(0, 0, 0)
    const { strength, turn } = windFieldAt(x, z, this.windOffset, this.windClock, w.gustiness, w.veer)
    const c = Math.cos(turn)
    const s = Math.sin(turn)
    const vx = this.windVelocity.x
    const vz = this.windVelocity.z
    return out.set((vx * c - vz * s) * strength, 0, (vx * s + vz * c) * strength)
  }

  /** Where the sun and the moon are at this time of day */
  skyTime(): SkyTime | undefined {
    const c = this.clock
    return c && {
      time: this.time,
      dayOfYear: c.dayOfYear,
      latitude: c.latitude,
      north: c.north,
    }
  }

  /** Move on by `delta` seconds: the clock, the gusts, the clouds drifting with the wind. Fires the clock's events */
  advance(delta: number): void {
    if (this.clock && this.clock.dayLength > 0)
      this.time = MathUtils.euclideanModulo(this.time + delta * 24 / (this.clock.dayLength * 60), 24)
    this.windClock += delta
    this.cloudTime += delta
    this.updateWind()
    // the noise moves against the sample position, so the clouds travel WITH the wind
    this.windOffset.addScaledVector(this.windVelocity, -delta)
    this.updateSky()
    this.fireClockEvents()
  }

  /** Set the time of day (h). Fires no sunrise or hour on the way */
  setTime(hours: number): void {
    this.time = MathUtils.euclideanModulo(hours, 24)
    this.updateSky()
    this.lastHour = Math.floor(this.time)
    this.lastSunUp = this.sunDirection.y > 0
    this.trigger('changed', 'time')
  }

  /** Change the clock's settings: a new `time` jumps there */
  setClock(changes: Partial<ClockSettings>): void {
    if (!this.clock)
      return
    Object.assign(this.clock, changes)
    if (changes.time !== undefined)
      this.setTime(changes.time)
    else
      this.updateSky()
    this.trigger('changed', 'clock')
  }

  setWind(changes: Partial<WindSettings>): void {
    if (!this.wind)
      return
    Object.assign(this.wind, changes)
    this.updateWind()
    this.trigger('changed', 'wind')
  }

  setClouds(changes: Partial<CloudLayer>): void {
    if (!this.clouds)
      return
    Object.assign(this.clouds, changes)
    this.trigger('changed', 'clouds')
  }

  /** A Sun (its settings), or none. Starts the clock at its time */
  useClock(clock: ClockSettings | undefined): void {
    this.clock = clock && {
      ...clock,
      ...this.remote('clock'),
    }
    if (this.clock && this.authority === 'local')
      this.setTime(this.clock.time)
    this.updateSky()
    this.trigger('changed', 'clock')
  }

  useWind(wind: WindSettings | undefined): void {
    this.wind = wind && {
      ...wind,
      ...this.remote('wind'),
    }
    this.updateWind()
    this.trigger('changed', 'wind')
  }

  useClouds(clouds: CloudLayer | undefined): void {
    this.clouds = clouds && {
      ...clouds,
      ...this.remote('clouds'),
    }
    this.trigger('changed', 'clouds')
  }

  /** Following a server: its settings for a part, which win over the scene's */
  private remote<K extends 'clock' | 'wind' | 'clouds'>(part: K): SkySnapshot[K] | undefined {
    return this.authority === 'remote'
      ? this.lastSnapshot?.[part]
      : undefined
  }

  snapshot(): SkySnapshot {
    return {
      clock: this.clock && { ...this.clock },
      time: this.time,
      wind: this.wind && { ...this.wind },
      windClock: this.windClock,
      clouds: this.clouds && { ...this.clouds },
      cloudTime: this.cloudTime,
      windOffset: this.windOffset.toArray(),
    }
  }

  /** The server's state: from now on this side follows it */
  applySnapshot(snapshot: SkySnapshot): void {
    this.authority = 'remote'
    this.lastSnapshot = snapshot
    // Only what the server has: a part this side's scene has and the server's doesn't stays as it is
    if (snapshot.clock && this.clock)
      Object.assign(this.clock, snapshot.clock)
    if (snapshot.wind && this.wind)
      Object.assign(this.wind, snapshot.wind)
    if (snapshot.clouds && this.clouds)
      Object.assign(this.clouds, snapshot.clouds)
    const jumped = Math.abs(this.time - snapshot.time) > 0.25
    this.time = snapshot.time
    this.windClock = snapshot.windClock
    this.cloudTime = snapshot.cloudTime
    this.windOffset.fromArray(snapshot.windOffset)
    this.updateWind()
    this.updateSky()
    if (jumped) {
      this.lastHour = Math.floor(this.time)
      this.lastSunUp = this.sunDirection.y > 0
    }
    this.trigger('changed', 'snapshot')
  }

  /**
   * Clouds where the game wants them, over the layer's own coverage (cumulus over thermals, a cap on a peak): each
   * cell's middle in world space, its radius and the coverage it brings. The game's own, never sent: each side works
   * its cells out. None: the layer alone
   */
  useCloudCells(cells: readonly CloudCell[] | undefined): void {
    this.cloudCells = cells && cloudCellMap(cells)
    this.cloudCellsVersion++
  }

  /** Back to where it starts: no parts, deciding for itself */
  reset(): void {
    this.clock = undefined
    this.wind = undefined
    this.clouds = undefined
    this.cloudCells = undefined
    this.cloudCellsVersion++
    this.authority = 'local'
    this.time = 12
    this.windClock = 0
    this.cloudTime = 0
    this.windOffset.set(0, 0, 0)
    this.windVelocity.set(0, 0, 0)
    this.lastHour = -1
    this.lastSunUp = undefined
    this.lastSnapshot = undefined
  }

  private updateWind() {
    const w = this.wind
    if (!w) {
      this.windVelocity.set(0, 0, 0)
      return
    }
    const t = this.windClock * 2 * Math.PI / Math.max(w.gustPeriod, 0.1)
    const speed = Math.max(0, w.speed * (1 + w.gustiness * wobble(t, 0.4)))
    const from = MathUtils.degToRad(w.from + w.veer * wobble(t * 0.37, 2.1))
    // Blowing towards the opposite bearing: -z is 0°, +x is 90°
    this.windVelocity.set(-Math.sin(from), 0, Math.cos(from)).multiplyScalar(speed)
  }

  private updateSky() {
    const at = this.skyTime()
    if (!at)
      return
    sunDirection(at, this.sunDirection)
    moonDirection(at, this.moonDirection)
    this.moonAge = moonAge(at)
    starRotation(at, this.starRotation)
    this.daylight = MathUtils.smoothstep(this.sunDirection.y, -0.2, 0.12)
  }

  private fireClockEvents() {
    if (!this.clock)
      return
    const hour = Math.floor(this.time)
    if (this.lastHour >= 0 && hour !== this.lastHour)
      this.trigger('hour', hour)
    this.lastHour = hour
    const up = this.sunDirection.y > 0
    if (this.lastSunUp !== undefined && up !== this.lastSunUp)
      this.trigger(up ? 'sunrise' : 'sunset')
    this.lastSunUp = up
  }
}

/** The game's sky, on this side */
export const skyState = new SkyState()
