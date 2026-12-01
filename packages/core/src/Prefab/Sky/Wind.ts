import type { PropertyField } from '../../Editor/EditorHelper'
import type { WindSettings } from './skyState'
import type { SkyPart } from './skySystem'
import { ArrowHelper, Vector3 } from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { readProps, slider } from './props'
import { skyState, WIND_DEFAULTS } from './skyState'
import { skySystem } from './skySystem'

export type WindProps = WindSettings

export { WIND_DEFAULTS }

/**
 * The wind: a velocity for the air, with gusts and a direction that wanders. It's game state (skyState): it runs here in
 * single player and the editor, on the server with one. The Clouds drift with it; game code reads it from
 * `skyState.windVelocity` (or `velocity` here) for anything else that should move with the air, on either side. In the
 * editor an arrow shows where it blows.
 */
export default class Wind extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: WindProps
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
    skyState.useWind(this.props)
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
    return skyState.windVelocity
  }

  /** The props to save */
  sceneProps(): Record<string, unknown> {
    return { ...this.props }
  }

  /** What logging it shows (the world logs objects it destroys): its settings, not its GPU resources */
  toJSON(): Record<string, unknown> {
    return { prefab: 'Wind', props: this.props }
  }

  /** skyState moves the air: this only shows it */
  frame(_delta: number): void {
    if (this.arrow) {
      const speed = skyState.windVelocity.length()
      this.arrow.position.copy(this.position)
      if (speed > 1e-3)
        this.arrow.setDirection(skyState.windVelocity.clone().normalize())
      this.arrow.setLength(1 + Math.min(speed, 30) * 0.3, 0.8, 0.5)
    }
  }

  private properties(): PropertyField[] {
    const p = this.props
    // Saved with the scene, and the running wind changed with them
    const set = (key: keyof WindSettings) => (v: number) => {
      p[key] = v
      skyState.setWind({ [key]: v })
    }
    return [
      slider('speed (m/s)', 0, 40, 0.1, () => p.speed, set('speed')),
      slider('from (deg)', 0, 360, 1, () => p.from, set('from')),
      slider('gustiness', 0, 1, 0.01, () => p.gustiness, set('gustiness')),
      slider('gust period (s)', 1, 60, 0.5, () => p.gustPeriod, set('gustPeriod')),
      slider('veer (deg)', 0, 90, 1, () => p.veer, set('veer')),
    ]
  }

  update(_delta: number): void {}

  destroy(): void {
    skyState.useWind(undefined)
    skySystem.remove('wind', this)
    if (this.arrow) {
      this.arrow.removeFromParent()
      this.arrow.dispose()
    }
    super.destroy()
  }
}
