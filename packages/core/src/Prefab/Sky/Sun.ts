import type { Camera, DirectionalLight } from 'three'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { ClockSettings } from './skyState'
import type { SkyPart } from './skySystem'
import { Color, HemisphereLight, MathUtils, Matrix4, Vector3 } from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { luminance, transmittanceTo } from './air'
import { readProps, slider } from './props'
import { CLOCK_DEFAULTS, skyState } from './skyState'
import { skySystem } from './skySystem'

/** The clock's settings (game state, see skyState) and how the sun lights the scene */
export interface SunProps extends ClockSettings {
  /** The direct light's intensity with the sun overhead */
  intensity: number
  /**
   * The direct light's intensity under a full moon high up. The real moon's is far dimmer, and without an eye's adaptation
   * the night would be black: this is a game's night, dark but readable
   */
  moonlight: number
  /** The ambient light's intensity at noon when the Sky doesn't light the scene, and at night whether it does or not */
  ambient: number
  castShadow: boolean
  /**
   * One cascade: half the width of the square around the camera that gets shadows (m). More: where the nearest cascade
   * ends (m from the camera), the sharpest
   */
  shadowArea: number
  /**
   * The shadow's cascades (1..4). 1: one square around the camera, shadowArea across. More: the view split at distances
   * from shadowArea out to shadowDistance, a map each, sharp close by and coarser further out, fading into one another.
   * Each draws the scene into its map again
   */
  cascades: number
  /** With cascades: how far from the camera there are shadows (m) */
  shadowDistance: number
  /** With cascades: how far sunward of what it shades each cascade looks for casters (m), as high as a mountain or a mast */
  shadowMargin: number
}

export const SUN_DEFAULTS: SunProps = {
  ...CLOCK_DEFAULTS,
  intensity: 3,
  moonlight: 0.5,
  ambient: 1,
  castShadow: true,
  shadowArea: 50,
  cascades: 1,
  shadowDistance: 3000,
  shadowMargin: 1000,
}

/** The ambient's colours facing up by day and at night, and facing down */
const AMBIENT = {
  day: new Color('#a9c8ee'),
  dusk: new Color('#c79a86'),
  night: new Color('#1b2a4a'),
  ground: new Color('#6b6253'),
}
/** The moon's light, before the air tints it */
const MOON_COLOR = new Color(0.55, 0.7, 1)
/** Ambient left at night, against the day's: under a full moon, and a moonless night a third of it */
const NIGHT_AMBIENT = 0.25

const _tint = new Color()
const _overhead = new Color()
const _centre = new Vector3()
const _sky = new Color()
const _axes = new Matrix4()
const _inverse = new Matrix4()
const _origin = new Vector3()
const _up = new Vector3(0, 1, 0)

/**
 * The sun, the moon and the time of day. The clock is game state (skyState): it runs here in single player and the
 * editor, on the server with one. This drives the world's sun light from it (its direction, colour, intensity and shadow
 * area around the camera) and an ambient light, and tells the Sky, the Atmosphere and the Clouds where the sun is. After
 * dark the moon takes over the light, as bright as its phase. With `dayLength` the day goes by on its own.
 */
export default class Sun extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: SunProps
  private ambientLight = new HemisphereLight()
  private lightBefore?: {
    color: Color
    intensity: number
    castShadow: boolean
    bias: number
    normalBias: number
    position: Vector3
    target: Vector3
    shadow: { left: number, right: number, top: number, bottom: number, near: number, far: number }
  }

  /** Null when there's a Sun in the scene already */
  static create(position: Vector3, props?: Record<string, unknown>): Sun | null {
    if (skySystem.get('sun')) {
      Game.instance().logger?.warn('There is a Sun in the scene already')
      return null
    }
    return new Sun(position, props)
  }

  private constructor(position: Vector3, props?: Record<string, unknown>) {
    super(undefined, position)
    this.props = readProps(SUN_DEFAULTS, props)
    skyState.useClock(this.clockSettings())

    const light = skySystem.sunLight
    if (light) {
      const camera = light.shadow.camera
      this.lightBefore = {
        color: light.color.clone(),
        intensity: light.intensity,
        castShadow: light.castShadow,
        bias: light.shadow.bias,
        normalBias: light.shadow.normalBias,
        position: light.position.clone(),
        target: light.target.position.clone(),
        shadow: {
          left: camera.left,
          right: camera.right,
          top: camera.top,
          bottom: camera.bottom,
          near: camera.near,
          far: camera.far,
        },
      }
      // Its target moves with the camera: it must be in the scene for its matrix to follow
      if (!light.target.parent)
        Game.instance().scene.add(light.target)
    }
    this.ambientLight.name = 'Sun ambient'
    Game.instance().scene.add(this.ambientLight)

    skySystem.add('sun', this)
    this.registerEditorHelper(position, 'Sun', {
      onMove: delta => this.position.add(delta),
      properties: this.properties(),
    })
  }

  /** The props to save */
  sceneProps(): Record<string, unknown> {
    return { ...this.props }
  }

  /** What logging it shows (the world logs objects it destroys): its settings, not its GPU resources */
  toJSON(): Record<string, unknown> {
    return { prefab: 'Sun', props: this.props }
  }

  /** The time of day now (h), skyState's */
  get time(): number {
    return skyState.time
  }

  /** Jump to a time of day (h) */
  setTime(hours: number): void {
    skyState.setTime(hours)
  }

  private clockSettings(): ClockSettings {
    const { time, dayLength, dayOfYear, latitude, north } = this.props
    return {
      time,
      dayLength,
      dayOfYear,
      latitude,
      north,
    }
  }

  frame(_delta: number, camera: Camera): void {
    const p = this.props
    const sky = skySystem
    sky.sunDirection.copy(skyState.sunDirection)
    sky.moonDirection.copy(skyState.moonDirection)
    sky.moonAge = skyState.moonAge
    sky.starRotation.copy(skyState.starRotation)
    sky.sunIntensity = p.intensity

    // Through the air: warmer and dimmer the lower it stands, gone below the horizon
    const overhead = luminance(transmittanceTo(0, 1, _overhead))
    const sunUp = MathUtils.smoothstep(sky.sunDirection.y, -0.015, 0.03)
    const moonUp = MathUtils.smoothstep(sky.moonDirection.y, -0.015, 0.05)
    // How much of the moon's face the sun lights
    const phase = (1 - Math.cos(2 * Math.PI * sky.moonAge)) / 2
    sky.daylight = skyState.daylight

    if (sunUp > 0) {
      sky.lightDirection.copy(sky.sunDirection)
      transmittanceTo(0, sky.sunDirection.y, _tint)
      sky.lightColor.copy(_tint).multiplyScalar(p.intensity * sunUp / overhead)
    }
    else {
      sky.lightDirection.copy(sky.moonDirection)
      transmittanceTo(0, sky.moonDirection.y, _tint)
      sky.lightColor.copy(_tint).multiply(MOON_COLOR).multiplyScalar(p.moonlight * phase * moonUp * (1 - sky.daylight) / overhead)
    }

    this.updateLight(camera)
    this.updateAmbient(phase * moonUp)
  }

  private updateLight(camera: Camera) {
    const light = skySystem.sunLight
    if (!light)
      return
    const p = this.props
    const intensity = Math.max(skySystem.lightColor.r, skySystem.lightColor.g, skySystem.lightColor.b)
    light.intensity = intensity
    if (intensity > 0)
      light.color.copy(skySystem.lightColor).multiplyScalar(1 / intensity)
    light.castShadow = p.castShadow

    // Cascades, or the one square below
    const count = Math.round(MathUtils.clamp(p.cascades, 1, 4))
    const game = Game.instance()
    skySystem.sunShadow.setCascades(count > 1
      ? {
          count,
          first: Math.max(p.shadowArea, 1),
          distance: Math.max(p.shadowDistance, p.shadowArea + 1),
          margin: Math.max(p.shadowMargin, 0),
        }
      : undefined, light, game.camera.instance, game.renderer.instance as never)
    skySystem.sunShadow.update()

    // The shadow's square around the camera, moved in whole texels of the shadow map (in the light's own axes, as the
    // map lies) so the shadows don't crawl and shimmer as the camera moves
    const shadow = light.shadow
    const area = Math.max(p.shadowArea, 1)
    const reach = area * 4
    camera.getWorldPosition(_centre)
    const texel = (2 * area) / shadow.mapSize.x
    _axes.lookAt(skySystem.lightDirection, _origin, _up)
    _inverse.copy(_axes).invert()
    _centre.applyMatrix4(_inverse)
    _centre.set(Math.round(_centre.x / texel) * texel, Math.round(_centre.y / texel) * texel, _centre.z)
    _centre.applyMatrix4(_axes)
    light.target.position.copy(_centre)
    light.position.copy(_centre).addScaledVector(skySystem.lightDirection, reach)
    light.target.updateMatrixWorld()
    light.updateMatrixWorld()
    const cam = shadow.camera
    if (cam.right !== area || cam.far !== reach * 2) {
      cam.left = -area
      cam.right = area
      cam.top = area
      cam.bottom = -area
      cam.near = 0.5
      cam.far = reach * 2
      cam.updateProjectionMatrix()
    }
    // Off the surface by about a texel, so a surface doesn't shadow itself (acne: stripes that crawl as the map moves)
    shadow.normalBias = texel * 1.5
    shadow.bias = -texel * 0.5 / (cam.far - cam.near)
  }

  /** The sky's light: blue by day, warm at dusk, dark blue under the moon. By day not while the Sky lights the scene itself */
  private updateAmbient(moonlit: number) {
    const sky = skySystem
    const day = sky.daylight
    const dusk = MathUtils.smoothstep(day, 0, 0.5) * (1 - MathUtils.smoothstep(day, 0.5, 1))
    _sky.copy(AMBIENT.night).lerp(AMBIENT.day, day).lerp(AMBIENT.dusk, dusk * 0.6)
    this.ambientLight.color.copy(_sky)
    this.ambientLight.groundColor.copy(AMBIENT.ground)
    const night = NIGHT_AMBIENT * (0.33 + 0.67 * moonlit) * (1 - day)
    // The Sky's light of itself is all but black at night: the night's floor stays
    this.ambientLight.intensity = this.props.ambient * (sky.skyLightsScene
      ? night
      : Math.max(day, night))
  }

  private properties(): PropertyField[] {
    const p = this.props
    // The clock's settings: saved with the scene, and the running clock changed with them
    const clock = (key: 'time' | 'dayLength' | 'dayOfYear' | 'latitude' | 'north') => (v: number) => {
      p[key] = v
      skyState.setClock({ [key]: v })
    }
    return [
      slider('time of day', 0, 24, 0.05, () => skyState.time, clock('time')),
      slider('day length (min, 0 = still)', 0, 120, 0.5, () => p.dayLength, clock('dayLength')),
      slider('day of year', 1, 365, 1, () => p.dayOfYear, clock('dayOfYear')),
      slider('latitude', -90, 90, 0.5, () => p.latitude, clock('latitude')),
      slider('north', 0, 360, 1, () => p.north, clock('north')),
      slider('intensity', 0, 10, 0.05, () => p.intensity, (v) => { p.intensity = v }),
      slider('moonlight', 0, 1, 0.01, () => p.moonlight, (v) => { p.moonlight = v }),
      slider('ambient', 0, 3, 0.05, () => p.ambient, (v) => { p.ambient = v }),
      {
        type: 'checkbox',
        label: 'cast shadow',
        getValue: () => p.castShadow,
        setValue: (v) => { p.castShadow = v },
      },
      slider('cascades (1 = one square)', 1, 4, 1, () => p.cascades, (v) => { p.cascades = v }),
      slider('shadow area / nearest cascade (m)', 10, 500, 5, () => p.shadowArea, (v) => { p.shadowArea = v }),
      slider('cascades\' distance (m)', 200, 20000, 100, () => p.shadowDistance, (v) => { p.shadowDistance = v }),
      slider('cascades\' margin (m)', 0, 5000, 50, () => p.shadowMargin, (v) => { p.shadowMargin = v }),
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    skyState.useClock(undefined)
    skySystem.sunShadow.setCascades(undefined, skySystem.sunLight, Game.instance().camera.instance, Game.instance().renderer.instance as never)
    skySystem.remove('sun', this)
    this.ambientLight.removeFromParent()
    this.ambientLight.dispose()
    const light: DirectionalLight | undefined = skySystem.sunLight
    const before = this.lightBefore
    if (light && before) {
      light.color.copy(before.color)
      light.intensity = before.intensity
      light.castShadow = before.castShadow
      light.shadow.bias = before.bias
      light.shadow.normalBias = before.normalBias
      light.position.copy(before.position)
      light.target.position.copy(before.target)
      Object.assign(light.shadow.camera, before.shadow)
      light.shadow.camera.updateProjectionMatrix()
    }
    super.destroy()
  }
}
