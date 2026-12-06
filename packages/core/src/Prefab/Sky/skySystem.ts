import type { Camera, DirectionalLight } from 'three'
import type NetworkManager from '../../Networking/Client/NetworkManager'
import type { SkySnapshot } from './skyState'
import { renderGroup, uniform } from 'three/tsl'
import { Color, MathUtils, Matrix4, Vector3 } from 'three/webgpu'
import Game from '../../Game'
import EventEmitter from '../../Utils/EventEmitter'
import { AirLuts } from './air'
import { SKY_STATE_REQUEST } from './skyProtocol'
import { SKY_STATE_EVENT, skyState } from './skyState'
import { SunShadow } from './sunShadow'

/*
 * What the sky's prefabs share, so each works on its own and they build on each other when several are in the scene:
 *
 * - Sun: the time of day, which moves the sun, the moon and the stars and drives the world's sun light. Without it the
 *   others take the sun from the world's sun light (`world.environment.sunLight`), wherever the game put it
 * - Sky: the dome, with the sun's and moon's discs and the stars, and the scene's ambient light from it
 * - Atmosphere: the air's settings, and the haze over distant objects. Without it the Sky and the Sun use a clear day's air
 * - Wind: the air's velocity, which the clouds drift with. Without it there is none
 * - Clouds: a volumetric cloud layer, lit by the sun or the moon, hazed by the Atmosphere, shading the ground
 *
 * At most one of each. The parts are advanced here every rendered frame, in that order, so each sees this frame's sun.
 *
 * The time of day, the wind and the cloud layer are game state (skyState), the same on the server: the client runs it
 * itself (single player, the editor) until a server sends it, and follows the server from then on
 */

export type SkyPartName = 'sun' | 'wind' | 'atmosphere' | 'sky' | 'clouds'
const ORDER: SkyPartName[] = [
  'sun',
  'wind',
  'atmosphere',
  'sky',
  'clouds',
]

export interface SkyPart {
  /** Called every rendered frame, the parts in ORDER, with the camera's matrices up to date */
  frame(delta: number, camera: Camera): void
}

/** The sun when the game has said nothing: 40° up in the south-east */
const DEFAULT_SUN = new Vector3(0.45, 0.64, 0.62).normalize()
/** The direct light's intensity with the sun overhead, when the world's light gives none to go by */
export const DEFAULT_SUN_INTENSITY = 3

const _a = new Vector3()
const _b = new Vector3()

export class SkySystem extends EventEmitter {
  /** Towards the sun */
  readonly sunDirection = DEFAULT_SUN.clone()
  /** Towards the moon */
  readonly moonDirection = DEFAULT_SUN.clone().negate()
  /** The moon's age in its month: 0 new, 0.5 full */
  moonAge = 0.5
  /** Towards the light that's up: the sun by day, the moon by night */
  readonly lightDirection = DEFAULT_SUN.clone()
  /** That light's colour times its intensity, at the ground (what the world's sun light shines with) */
  readonly lightColor = new Color(1, 1, 1).multiplyScalar(DEFAULT_SUN_INTENSITY)
  /** The direct light's intensity with the sun overhead: the sun above the air is as bright as it takes */
  sunIntensity = DEFAULT_SUN_INTENSITY
  /** 1 in daylight, 0 at night, in between at dusk: how much light the sky gives */
  daylight = 1
  /** World directions to the star field's own */
  readonly starRotation = new Matrix4()
  /** The air's velocity (m/s), skyState's */
  get windVelocity(): Vector3 {
    return skyState.windVelocity
  }

  /** The sky's brightness against the sun's, 1 as the air scatters it (the Sky's setting) */
  skyLuminance = 1
  /** The Sky lights the scene with an environment map of itself: the Sun's own ambient light stands down */
  skyLightsScene = false

  /** What the shaders read: updated in place each frame */
  readonly uniforms = {
    sunDirection: uniform(DEFAULT_SUN.clone()).setGroup(renderGroup),
    moonDirection: uniform(DEFAULT_SUN.clone().negate()).setGroup(renderGroup),
    moonAge: uniform(0.5).setGroup(renderGroup),
    lightDirection: uniform(DEFAULT_SUN.clone()).setGroup(renderGroup),
    lightColor: uniform(new Color(1, 1, 1)).setGroup(renderGroup),
    daylight: uniform(1).setGroup(renderGroup),
    starRotation: uniform(new Matrix4()).setGroup(renderGroup),
    windVelocity: uniform(new Vector3()).setGroup(renderGroup),
    /** 1 while the Atmosphere draws the aerial perspective, which the clouds then read */
    aerialOn: uniform(0).setGroup(renderGroup),
  }

  /** The air's LUTs, while the Sky or the Atmosphere need them */
  luts?: AirLuts

  private parts = new Map<SkyPartName, SkyPart>()
  private onFrame = (delta: number) => this.frame(delta)
  private listening = false
  /** The sun light's shadow node: the Sun's cascades and the Clouds' shade on it */
  readonly sunShadow = new SunShadow(() => this.rebuildSunShadow())
  /** Frames left of the sun light's shadow being rebuilt (rebuildSunShadow) */
  private shadowRebuild = 0
  private castShadowAfter = false
  /** The connection to the server this listens to for the sky's state */
  private network?: NetworkManager

  /** The part of that name in the scene, if there is one */
  get<T extends SkyPart>(name: SkyPartName): T | undefined {
    return this.parts.get(name) as T | undefined
  }

  /** Put `part` in. False when there's one of that name already: there is one sun, one sky… */
  add(name: SkyPartName, part: SkyPart): boolean {
    if (this.parts.has(name))
      return false
    this.parts.set(name, part)
    this.listen()
    if ((name === 'sky' || name === 'atmosphere') && !this.luts)
      this.luts = new AirLuts(Game.instance().renderer.instance)
    this.trigger('changed', name)
    return true
  }

  remove(name: SkyPartName, part: SkyPart): void {
    if (this.parts.get(name) !== part)
      return
    this.parts.delete(name)
    if (!this.parts.has('sky') && !this.parts.has('atmosphere')) {
      this.luts?.dispose()
      this.luts = undefined
    }
    this.stopWhenIdle()
    this.trigger('changed', name)
  }

  /**
   * Have every lit material take up the sun light's `shadow.shadowNode` anew (the Clouds' adds their shadow to it). Three
   * keeps a light's shadow node once its materials are built, and builds them again when the light's castShadow changes:
   * so its shadow is off for a frame, then back
   */
  rebuildSunShadow(): void {
    this.shadowRebuild = 2
    this.listen()
  }

  private listen() {
    if (this.listening)
      return
    Game.instance().on('beforeRender', this.onFrame)
    this.listening = true
  }

  private stopWhenIdle() {
    if (this.parts.size || this.shadowRebuild > 0 || !this.listening)
      return
    Game.instance().off('beforeRender', this.onFrame)
    this.listening = false
    this.reset()
  }

  /** The world's sun light, which the Sun drives and the others read when there is no Sun */
  get sunLight(): DirectionalLight | undefined {
    return Game.instance().world?.environment?.sunLight
  }

  /** Everything back to where it starts, once the last part has gone */
  private reset() {
    this.skyLightsScene = false
    this.skyLuminance = 1
  }

  /** No Sun: the sun is where the world's sun light shines from, as bright as it is */
  private sunFromLight() {
    const light = this.sunLight
    if (!light)
      return
    light.getWorldPosition(_a)
    light.target.getWorldPosition(_b)
    if (_a.distanceToSquared(_b) < 1e-8)
      return
    this.sunDirection.copy(_a).sub(_b).normalize()
    this.moonDirection.copy(this.sunDirection).negate()
    this.lightDirection.copy(this.sunDirection)
    this.lightColor.copy(light.color).multiplyScalar(light.intensity)
    this.sunIntensity = light.intensity > 0
      ? light.intensity
      : DEFAULT_SUN_INTENSITY
    this.daylight = MathUtils.smoothstep(this.sunDirection.y, -0.1, 0.1)
    this.starRotation.identity()
  }

  /**
   * Listen to the game's server for the sky's state, once it has a connection: it decides from then on. Asks for it
   * too, in case it was sent before this listened. The editor previews its own instead
   */
  private followServer() {
    const game = Game.instance() as Game & { network?: NetworkManager }
    if (game.editor)
      skyState.authority = 'local'
    const network = game.network
    if (!network || network === this.network)
      return
    this.network = network
    network.socket.on(SKY_STATE_EVENT, (data) => {
      if (!Game.instance().editor && this.network === network)
        skyState.applySnapshot(data as unknown as SkySnapshot)
    })
    network.on('disconnect', () => {
      if (this.network === network)
        skyState.authority = 'local'
    })
    if (network.connected) {
      network.socket.emit(SKY_STATE_REQUEST, {}, { reliable: true })
    }
    else {
      // Not the socket's onConnect(): with geckos that connects again, and the second handshake breaks the first
      const ask = () => {
        network.off('connect', ask)
        if (this.network === network)
          network.socket.emit(SKY_STATE_REQUEST, {}, { reliable: true })
      }
      network.on('connect', ask)
    }
  }

  private frame(delta: number) {
    const camera = Game.instance().camera.instance
    camera.updateMatrixWorld()

    this.followServer()
    // Also while following a server: the clock and the gusts carry on between its snapshots
    skyState.advance(delta)

    if (this.parts.has('sun'))
      this.parts.get('sun')!.frame(delta, camera)
    else
      this.sunFromLight()
    this.holdShadow()

    const u = this.uniforms
    u.sunDirection.value.copy(this.sunDirection)
    u.moonDirection.value.copy(this.moonDirection)
    u.moonAge.value = this.moonAge
    u.lightDirection.value.copy(this.lightDirection)
    u.lightColor.value.copy(this.lightColor)
    u.daylight.value = this.daylight
    u.starRotation.value.copy(this.starRotation)

    if (this.luts) {
      this.luts.setSun(this.sunDirection, this.sunIntensity, this.skyLuminance)
      this.luts.setCamera(camera)
    }

    for (const name of ORDER) {
      if (name === 'sun')
        continue
      this.parts.get(name)?.frame(delta, camera)
    }
    u.windVelocity.value.copy(this.windVelocity)
    this.stopWhenIdle()
  }

  /** rebuildSunShadow's frame without the shadow, then the frame it's back */
  private holdShadow() {
    const light = this.sunLight
    if (this.shadowRebuild === 0 || !light)
      return
    if (this.shadowRebuild === 2) {
      this.castShadowAfter = light.castShadow
      light.castShadow = false
    }
    else {
      light.castShadow = this.castShadowAfter
    }
    this.shadowRebuild--
  }
}

/** The game's sky */
export const skySystem = new SkySystem()
