import type { PropertyField } from '../../Editor/EditorHelper'
import type { SkyPart } from './skySystem'
import { ArrowHelper, MathUtils, Vector3 } from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { readProps, slider } from './props'
import { skySystem } from './skySystem'

export interface WindProps {
  /** Mean speed (m/s) */
  speed: number
  /** The bearing it blows from (degrees): 0 from the world's -z ("north"), 90 from +x */
  from: number
  /** How much the gusts add and take away, against the mean speed: 0 steady, 1 from calm to twice the mean */
  gustiness: number
  /** About how long a gust lasts (s) */
  gustPeriod: number
  /** How far the direction swings either way (degrees) */
  veer: number
}

export const WIND_DEFAULTS: WindProps = {
  speed: 5,
  from: 270,
  gustiness: 0.3,
  gustPeriod: 8,
  veer: 10,
}

/** Smooth, never repeating noise in -1..1 from a few incommensurate sines */
function wobble(t: number, seed: number): number {
  return (Math.sin(t * 1.0 + seed) * 0.5 + Math.sin(t * 2.31 + seed * 1.7) * 0.3 + Math.sin(t * 4.67 + seed * 2.9) * 0.2)
}

/**
 * The wind: a velocity for the air, with gusts and a direction that wanders. The Clouds drift with it; game code reads it
 * from `skySystem.windVelocity` (or `velocity` here) for anything else that should move with the air. In the editor an
 * arrow shows where it blows.
 */
export default class Wind extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: WindProps
  private clock = 0
  private arrow?: ArrowHelper

  /** Null when there's a Wind in the scene already */
  static create(position: Vector3, props?: Record<string, unknown>): Wind | null {
    if (skySystem.get('wind')) {
      Game.instance().logger?.warn('There is a Wind in the scene already')
      return null
    }
    return new Wind(position, props)
  }

  private constructor(position: Vector3, props?: Record<string, unknown>) {
    super(undefined, position)
    this.props = readProps(WIND_DEFAULTS, props)
    skySystem.add('wind', this)
    this.registerEditorHelper(position, 'Wind', {
      onMove: delta => this.position.add(delta),
      properties: this.properties(),
    })
    if (Game.instance().editor) {
      this.arrow = new ArrowHelper(new Vector3(1, 0, 0), position, 3, 0x66CCFF, 0.8, 0.5)
      Game.instance().scene.add(this.arrow)
      this.tagWithHelper(this.arrow)
    }
  }

  /** The air's velocity now (m/s) */
  get velocity(): Vector3 {
    return skySystem.windVelocity
  }

  /** The props to save */
  sceneProps(): Record<string, unknown> {
    return { ...this.props }
  }

  /** What logging it shows (the world logs objects it destroys): its settings, not its GPU resources */
  toJSON(): Record<string, unknown> {
    return { prefab: 'Wind', props: this.props }
  }

  frame(delta: number): void {
    const p = this.props
    this.clock += delta
    const t = this.clock * 2 * Math.PI / Math.max(p.gustPeriod, 0.1)
    const speed = Math.max(0, p.speed * (1 + p.gustiness * wobble(t, 0.4)))
    const from = MathUtils.degToRad(p.from + p.veer * wobble(t * 0.37, 2.1))
    // Blowing towards the opposite bearing: -z is 0°, +x is 90°
    skySystem.windVelocity.set(-Math.sin(from), 0, Math.cos(from)).multiplyScalar(speed)

    if (this.arrow) {
      this.arrow.position.copy(this.position)
      if (speed > 1e-3)
        this.arrow.setDirection(skySystem.windVelocity.clone().normalize())
      this.arrow.setLength(1 + Math.min(speed, 30) * 0.3, 0.8, 0.5)
    }
  }

  private properties(): PropertyField[] {
    const p = this.props
    return [
      slider('speed (m/s)', 0, 40, 0.1, () => p.speed, (v) => { p.speed = v }),
      slider('from (deg)', 0, 360, 1, () => p.from, (v) => { p.from = v }),
      slider('gustiness', 0, 1, 0.01, () => p.gustiness, (v) => { p.gustiness = v }),
      slider('gust period (s)', 1, 60, 0.5, () => p.gustPeriod, (v) => { p.gustPeriod = v }),
      slider('veer (deg)', 0, 90, 1, () => p.veer, (v) => { p.veer = v }),
    ]
  }

  update(_delta: number): void {}

  destroy(): void {
    skySystem.remove('wind', this)
    if (this.arrow) {
      this.arrow.removeFromParent()
      this.arrow.dispose()
    }
    super.destroy()
  }
}
