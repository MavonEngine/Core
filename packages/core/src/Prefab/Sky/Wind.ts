import type { PropertyField } from '../../Editor/EditorHelper'
import type { WindSettings } from './skyState'
import type { SkyPart } from './skySystem'
import { ArrowHelper, Vector3 } from 'three'
import { mix, positionWorld, uniform } from 'three/tsl'
import { DoubleSide, Mesh, MeshBasicNodeMaterial, PlaneGeometry } from 'three/webgpu'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { worldTerrains } from '../../Terrain/ground'
import { registerTerrainSurfaceEffect } from '../../Terrain/terrainSurface'
import GameObject from '../../World/GameObject'
import { readProps, slider } from './props'
import { skyState, WIND_DEFAULTS } from './skyState'
import { skySystem } from './skySystem'
import { retainWindField, windHeatmap } from './windFieldNode'

export type WindProps = WindSettings

export { WIND_DEFAULTS }

/**
 * The wind: a velocity for the air, with gusts and a direction that wanders. It's game state (skyState): it runs here in
 * single player and the editor, on the server with one. The Clouds drift with it; game code reads it from
 * `skyState.windVelocity` (or `velocity` here) for anything else that should move with the air, on either side, and
 * `skyState.windAt(x, z)` for the wind at a place (stronger or weaker, turned a little: the wind field). In the editor
 * an arrow shows where it blows, and `debug` shows the wind field as a heatmap: over the terrain, or on a flat plane at
 * the Wind's height where there's none.
 */
export default class Wind extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: WindProps
  private arrow?: ArrowHelper
  /** The heatmap of the wind field, while debugging: on the terrains (a surface effect) or on a plane */
  private debugView?: { onTerrain: boolean, stop(): void, plane?: Mesh }
  private releaseWind?: () => void
  private debugTime = uniform(0)
  private debugCheck = 0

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

  /** Show the wind field as a heatmap (blue sheltered, green as the Wind, red gusting), or stop. Not saved */
  setDebug(on: boolean): void {
    this.debugView?.stop()
    this.debugView = undefined
    this.releaseWind?.()
    this.releaseWind = undefined
    if (!on)
      return
    this.releaseWind = retainWindField()
    const heat = windHeatmap(positionWorld.xz, this.debugTime)
    if (worldTerrains().length) {
      const stop = registerTerrainSurfaceEffect({
        id: 'wind:debug',
        apply: surface => ({
          color: mix(surface.color, heat, 0.8),
          roughness: surface.roughness,
        }),
      })
      this.debugView = { onTerrain: true, stop }
      return
    }
    const material = new MeshBasicNodeMaterial({ transparent: true, side: DoubleSide, depthWrite: false })
    material.colorNode = heat
    material.opacity = 0.8
    const plane = new Mesh(new PlaneGeometry(200, 200).rotateX(-Math.PI / 2), material)
    plane.name = 'Wind debug'
    plane.userData.isEditorInternal = true
    plane.raycast = () => {}
    Game.instance().scene.add(plane)
    this.debugView = {
      onTerrain: false,
      plane,
      stop: () => {
        plane.removeFromParent()
        plane.geometry.dispose()
        material.dispose()
      },
    }
  }

  /** skyState moves the air: this only shows it */
  frame(delta: number): void {
    const debug = this.debugView
    if (debug) {
      const game = Game.instance()
      this.debugTime.value += delta
      const camera = game.camera.worldPosition
      debug.plane?.position.set(camera.x, this.position.y, camera.z)
      // On the terrain while there is one, else the plane
      this.debugCheck -= delta
      if (this.debugCheck <= 0) {
        this.debugCheck = 1
        if (debug.onTerrain !== (worldTerrains().length > 0))
          this.setDebug(true)
      }
    }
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
      {
        type: 'checkbox',
        label: 'debug: show the wind field',
        getValue: () => !!this.debugView,
        setValue: v => this.setDebug(v),
      },
      slider('speed (m/s)', 0, 40, 0.1, () => p.speed, set('speed')),
      slider('from (deg)', 0, 360, 1, () => p.from, set('from')),
      slider('gustiness', 0, 1, 0.01, () => p.gustiness, set('gustiness')),
      slider('gust period (s)', 1, 60, 0.5, () => p.gustPeriod, set('gustPeriod')),
      slider('veer (deg)', 0, 90, 1, () => p.veer, set('veer')),
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    this.setDebug(false)
    skyState.useWind(undefined)
    skySystem.remove('wind', this)
    if (this.arrow) {
      this.arrow.removeFromParent()
      this.arrow.dispose()
    }
    super.destroy()
  }
}
