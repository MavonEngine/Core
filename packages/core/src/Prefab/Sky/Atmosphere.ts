import type { Vector3 } from 'three'
import type { Camera, Node } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { AirSettings } from './air'
import type { SkyPart } from './skySystem'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { aerialFog, AIR_DEFAULTS, setAir } from './air'
import { readProps, slider } from './props'
import { skySystem } from './skySystem'

export type AtmosphereProps = Omit<AirSettings, 'groundAlbedo'> & {
  /** Haze over distant objects (the aerial perspective). Off, the air still colours the sky and the sun */
  aerialPerspective: boolean
}

export const ATMOSPHERE_DEFAULTS: AtmosphereProps = {
  haze: AIR_DEFAULTS.haze,
  rayleigh: AIR_DEFAULTS.rayleigh,
  groundLevel: AIR_DEFAULTS.groundLevel,
  distanceScale: AIR_DEFAULTS.distanceScale,
  aerialPerspective: true,
}

/**
 * The air: how hazy it is, how blue, and where sea level is. The Sky's colours and the Sun's (warmer and dimmer low down)
 * come from it, and every material with `fog` is hazed by its distance through it (the scene's fog node, in place of its
 * fog while the Atmosphere is in). The Clouds are hazed the same way. For a small scene, `distanceScale` thickens the air
 * so the haze shows over hundreds of metres rather than kilometres.
 */
export default class Atmosphere extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: AtmosphereProps
  private fogBefore?: { fogNode: Node | null | undefined }
  private fogNode = aerialFog()

  /** Null when there's an Atmosphere in the scene already */
  static create(position: Vector3, props?: Record<string, unknown>): Atmosphere | null {
    if (skySystem.get('atmosphere')) {
      Game.instance().logger?.warn('There is an Atmosphere in the scene already')
      return null
    }
    return new Atmosphere(position, props)
  }

  private constructor(position: Vector3, props?: Record<string, unknown>) {
    super(undefined, position)
    this.props = readProps(ATMOSPHERE_DEFAULTS, props)
    this.apply()
    skySystem.add('atmosphere', this)
    this.setAerial(this.props.aerialPerspective)
    this.registerEditorHelper(position, 'Atmosphere', {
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
    return { prefab: 'Atmosphere', props: this.props }
  }

  private apply() {
    const { haze, rayleigh, groundLevel, distanceScale } = this.props
    setAir({
      haze,
      rayleigh,
      groundLevel,
      distanceScale,
    })
  }

  /** The haze on the scene's materials, on or off */
  private setAerial(on: boolean) {
    const scene = Game.instance().scene
    if (on && !this.fogBefore) {
      this.fogBefore = { fogNode: scene.fogNode }
      scene.fogNode = this.fogNode
    }
    else if (!on && this.fogBefore) {
      if (scene.fogNode === this.fogNode)
        scene.fogNode = this.fogBefore.fogNode ?? null
      this.fogBefore = undefined
    }
    skySystem.uniforms.aerialOn.value = on
      ? 1
      : 0
  }

  frame(_delta: number, camera: Camera): void {
    if (this.props.aerialPerspective)
      skySystem.luts?.drawAerial(camera)
  }

  /** How hazy the air is (see AirSettings.haze) */
  setHaze(haze: number): void {
    this.props.haze = Math.max(0, haze)
    this.apply()
  }

  private properties(): PropertyField[] {
    const p = this.props
    const set = (key: 'haze' | 'rayleigh' | 'groundLevel' | 'distanceScale') => (v: number) => {
      p[key] = v
      this.apply()
    }
    return [
      slider('haze', 0, 60, 0.1, () => p.haze, set('haze')),
      slider('blue (rayleigh)', 0, 4, 0.01, () => p.rayleigh, set('rayleigh')),
      slider('sea level (m)', -1000, 1000, 1, () => p.groundLevel, set('groundLevel')),
      slider('distance scale', 1, 200, 0.5, () => p.distanceScale, set('distanceScale')),
      {
        type: 'checkbox',
        label: 'haze on objects',
        getValue: () => p.aerialPerspective,
        setValue: (v) => {
          p.aerialPerspective = v
          this.setAerial(v)
        },
      },
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    this.setAerial(false)
    skySystem.remove('atmosphere', this)
    setAir({ ...AIR_DEFAULTS })
    super.destroy()
  }
}
