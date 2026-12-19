import type { BufferGeometry } from 'three'
import type { Camera, MeshStandardNodeMaterial, Scene, WebGPURenderer } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SceneObjectData } from '../../Scene/types'
import type { ShapePoint } from './waterShape'
import { Color, MathUtils, Mesh, Vector3 } from 'three'
import { positionWorld, reflector } from 'three/tsl'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { collectPushPoints, PushPoints } from '../../Shaders/Nodes/pushPoints'
import { worldTerrains } from '../../Terrain/ground'
import { registerTerrainSurfaceEffect } from '../../Terrain/terrainSurface'
import GameObject from '../../World/GameObject'
import { readProps } from '../Sky/props'
import { skyState } from '../Sky/skyState'
import { watchUnderwater } from './underwater'
import { waterRingGeometry } from './waterGeometry'
import { createWaterMaterial, createWaterUniforms, GRAVITY } from './waterMaterial'
import { addShapePoint, insideShape, longestEdge, shapeBounds, shapeFrom, squareShape } from './waterShape'
import { ShapeHandles } from './waterShapeHandles'
import { shoreWetness, wetSurface } from './waterShore'

export const WATER_TYPE = 'prefab:Water'

/** What of three's ReflectorBaseNode the terrain reflection wraps */
interface ReflectorInternals {
  getVirtualCamera(camera: Camera): Camera
  updateBefore(frame: { renderer: WebGPURenderer, scene: Scene }): unknown
}

export interface WaterProps {
  /** Its outline: points on its plane (x, z, m from its position), in order around it. Edited in the editor */
  shape: ShapePoint[]
  /** Goes on to the horizon (an ocean) rather than ending at its outline */
  followCamera: boolean
  /**
   * How far apart the mesh's vertices are next to the camera (m). Further out they're further apart, the waves' shape
   * coarser where it can't be seen (their light stays fine: it's worked out per pixel)
   */
  detail: number
  deepColor: string
  shallowColor: string
  /** Metres of water through which most of the light behind it is gone: small is murky, large is clear */
  clarity: number
  /** Crest to trough of the biggest waves (m), and their length (m) */
  waveHeight: number
  waveLength: number
  waveSpeed: number
  /** The bearing the waves come from (degrees, 0 from -z, 90 from +x) */
  waveDirection: number
  /** How sharp the crests are, 0 – 1 */
  choppiness: number
  /** Small ripples on top, 0 – 1 */
  ripples: number
  /** With a Wind in the scene, the waves come from its direction and grow with its speed */
  followWind: boolean
  foam: boolean
  /** How far from the shore the foam reaches (m of water) */
  foamWidth: number
  /** 0 a mirror, 1 matt */
  roughness: number
  /** How far the waves bend what's seen through the water */
  refraction: number
  /** The clouds show in it, while there are Clouds in the scene */
  reflectClouds: boolean
  /** The terrain shows in it: a mirror pass that draws the terrains again (at half resolution) */
  reflectTerrain: boolean
}

export const WATER_DEFAULTS: WaterProps = {
  shape: squareShape(40),
  followCamera: false,
  detail: 0.5,
  deepColor: '#0a3346',
  shallowColor: '#3f9a98',
  clarity: 3,
  waveHeight: 0.2,
  waveLength: 6,
  waveSpeed: 1,
  waveDirection: 240,
  choppiness: 0.5,
  ripples: 0.5,
  followWind: true,
  foam: true,
  foamWidth: 0.5,
  roughness: 0.05,
  refraction: 0.03,
  reflectClouds: true,
  reflectTerrain: false,
}

/** The waves added up, against the biggest: length, direction (degrees) and height */
const SPECTRUM: [number, number, number][] = [
  [1, 0, 1],
  [0.61, 28, 0.55],
  [0.38, -37, 0.35],
  [0.23, 63, 0.2],
]
/** How far the mesh reaches from the camera (m): past this the water isn't drawn */
const MAX_RADIUS = 30000
const MAX_PUSH_POINTS = 32
/** For each water's own id among the terrain surface effects */
let waterCount = 0
/**
 * The layer terrains are put on (as well as their own) for the terrain reflection's mirror pass, which sees only it. 31
 * is the engine's minimap
 */
export const WATER_REFLECTION_LAYER = 29
/** Seconds between looks for terrains to put on the reflection's layer */
const TERRAIN_SCAN = 0.5
/** Seconds the sea takes to settle (about two thirds of the way) into a new wind or setting */
const SEA_EASE = 3
/** Seconds the wet shore takes to dry down (about two thirds of the way) once the waves calm */
const SHORE_DRYING = 60

/**
 * Water: a surface of waves, see-through where it's shallow and deep-coloured where it's deep, with foam where it meets
 * the ground or anything standing in it.
 *
 * It works on its own, and with the other systems when they're in the scene:
 *   - the Wind (with `followWind`): the waves come from its direction and grow with its speed
 *   - the Sun and the Sky: it reflects the scene's environment (the Sky's light of itself) and the sun light, as any
 *     physical material does; the Atmosphere hazes it in the distance
 *   - anything in the world with `getPushPoints()` (PushSource), and `setPushPoints()`: rings spread around them
 *   - a Terrain or any other mesh: the shore shows where they meet the water, from the scene's depth. A Terrain gets
 *     wet (darker, glossier) where the waves wash over it, the wet band following each wave back down
 * Under it, the picture blurs and fades into the water's colour (underwater.ts), and the surface above shows the sky
 * through a bright window overhead, the water's own colour further out
 */
export default class Water extends WithEditorHelper(GameObject) {
  readonly props: WaterProps
  readonly mesh: Mesh<BufferGeometry, MeshStandardNodeMaterial>
  readonly uniforms = createWaterUniforms()
  readonly pushPoints = new PushPoints(MAX_PUSH_POINTS)
  private extraPushPoints: { position: Vector3, radius: number }[] = []
  /** The outline's handles in the editor */
  private handles?: ShapeHandles
  /** Goes up when the outline changes */
  shapeVersion = 0
  /** The terrain mirror pass, while `reflectTerrain` */
  private reflection?: ReturnType<typeof reflector>
  private terrainScan = 0
  /** How high above the calm level the shore is wet (m) */
  private wetLine = 0
  private stopUnderwater: () => void
  private stopShore: () => void
  /** The waves as they are, easing towards what the props or the Wind ask for */
  private sea = {
    started: false,
    from: 0,
    height: 0,
    length: 1,
  }

  private onFrame = (delta: number) => this.frame(delta)

  constructor(data: Pick<SceneObjectData, 'transform' | 'props'>) {
    const position = new Vector3(...data.transform.position)
    super(undefined, position)
    this.props = readProps({ ...WATER_DEFAULTS, shape: [] }, data.props)
    this.props.shape = shapeFrom(data.props?.shape) ?? squareShape(40)

    this.mesh = new Mesh(this.geometry(), this.material())
    this.mesh.name = 'Water'
    this.mesh.position.copy(position)
    this.mesh.receiveShadow = true
    // Its bounds don't know the waves
    this.mesh.frustumCulled = false
    this.applyLook()
    Game.instance().scene.add(this.mesh)
    Game.instance().on('beforeRender', this.onFrame)
    this.stopUnderwater = watchUnderwater(this)
    // The ground its waves wash over gets wet
    this.stopShore = registerTerrainSurfaceEffect({
      id: `water:${++waterCount}`,
      apply: surface => wetSurface(surface, shoreWetness(this.uniforms, positionWorld)),
    })

    this.registerEditorHelper(position, 'Water', {
      onMove: (delta) => {
        this.position.add(delta)
        this.handles?.moved(delta)
      },
      properties: this.properties(),
    })
    this.tagWithHelper(this.mesh)
    // The outline's points, to drag in the editor
    if (Game.instance().editor)
      this.handles = new ShapeHandles(this)
  }

  /** The props to save */
  sceneProps(): Record<string, unknown> {
    return {
      ...this.props,
      shape: this.props.shape.map(p => [...p]),
    }
  }

  /** What logging it shows: its settings, not its GPU resources */
  toJSON(): Record<string, unknown> {
    return { prefab: 'Water', props: this.props }
  }

  /** Push points of your own, besides those of the PushSources in the world */
  setPushPoints(points: { position: Vector3, radius: number }[]): void {
    this.extraPushPoints = points
  }

  /** The surface's height on a calm sea (m): its position's */
  get level(): number {
    return this.position.y
  }

  /**
   * The surface's height at world (x, z) with the waves as they are now, undefined outside the water: for floating
   * things, or whether something is under water. The waves' sideways push is left out
   */
  heightAt(x: number, z: number): number | undefined {
    const level = this.surfaceAt(x, z)
    if (level === undefined)
      return undefined
    let y = level
    this.uniforms.waves.forEach((wave, i) => {
      const { x: dx, y: dz, z: amplitude, w: k } = wave.value
      y += amplitude * Math.sin(k * (dx * x + dz * z) - this.uniforms.phases[i]!.value)
    })
    return y
  }

  /**
   * The calm surface's height where world (x, z) is under this water, undefined where it isn't: e.g. so grass doesn't
   * grow below it
   */
  surfaceAt(x: number, z: number): number | undefined {
    if (this.props.followCamera)
      return this.position.y
    return insideShape(this.props.shape, x - this.position.x, z - this.position.z)
      ? this.position.y
      : undefined
  }

  /** The outline changed (the editor): it's saved with the scene, and drawn from the next frame */
  shapeChanged(): void {
    this.shapeVersion++
  }

  /** The surface's material, with a terrain mirror pass when `reflectTerrain` (made anew when that changes) */
  private material(): MeshStandardNodeMaterial {
    this.dropReflection()
    let terrain: ReturnType<typeof reflector> | undefined
    if (this.props.reflectTerrain) {
      terrain = reflector({ resolutionScale: 0.5, bounces: false })
      const base = (terrain as unknown as { reflector: ReflectorInternals }).reflector
      // It sees the terrains alone, so the sky's reflection stays where there's no terrain
      const camera = base.getVirtualCamera.bind(base)
      base.getVirtualCamera = (c: Camera) => {
        const virtual = camera(c)
        virtual.layers.set(WATER_REFLECTION_LAYER)
        return virtual
      }
      const update = base.updateBefore.bind(base)
      base.updateBefore = (frame: { renderer: WebGPURenderer, scene: Scene }) => {
        const r = frame.renderer
        const scene = frame.scene as Scene & { backgroundNode?: unknown }
        const color = r.getClearColor(new Color())
        const alpha = r.getClearAlpha()
        const background = scene.background
        const backgroundNode = scene.backgroundNode
        // Over nothing: a scene's background (a colour, an environment map) would fill the whole mirror and cover the
        // sky, the clouds and the haze the water mirrors where there's no terrain
        r.setClearColor(color, 0)
        scene.background = null
        scene.backgroundNode = null
        try {
          return update(frame)
        }
        finally {
          r.setClearColor(color, alpha)
          scene.background = background
          scene.backgroundNode = backgroundNode
        }
      }
      // The mirror's plane: the water's, facing up
      terrain.target.rotateX(-Math.PI / 2)
      Game.instance().scene.add(terrain.target)
      this.reflection = terrain
    }
    const renderer = Game.instance().renderer.instance
    return createWaterMaterial(this.uniforms, this.pushPoints, renderer.reversedDepthBuffer, terrain)
  }

  private dropReflection() {
    if (!this.reflection)
      return
    this.reflection.target.removeFromParent()
    this.reflection.dispose()
    this.reflection = undefined
  }

  /** `reflectTerrain` changed: a new material, with or without the mirror pass */
  private remakeMaterial() {
    const old = this.mesh.material
    this.mesh.material = this.material()
    old.dispose()
    this.applyLook()
  }

  /** Rings around the camera, finest next to it: the same mesh whatever the water's size */
  private geometry(): BufferGeometry {
    return waterRingGeometry(Math.max(this.props.detail, 0.05), MAX_RADIUS)
  }

  private rebuild() {
    this.mesh.geometry.dispose()
    this.mesh.geometry = this.geometry()
  }

  private applyLook() {
    const u = this.uniforms
    const p = this.props
    u.deepColor.value.set(p.deepColor)
    u.shallowColor.value.set(p.shallowColor)
    u.clarity.value = p.clarity
    u.choppiness.value = p.choppiness
    u.ripples.value = p.ripples
    u.foam.value = p.foam
      ? 1
      : 0
    u.foamWidth.value = p.foamWidth
    u.refraction.value = p.refraction
    u.reflectClouds.value = p.reflectClouds
      ? 1
      : 0
    this.mesh.material.roughness = p.roughness
  }

  /**
   * The waves for now: the props', or with `followWind` the Wind's. Its mean speed and direction, not its gusts: a sea
   * doesn't change with every gust. They ease towards a change (the Wind coming in, a slider) over a few seconds, and
   * travel on at their speed
   */
  private updateWaves(delta: number) {
    const p = this.props
    let from = p.waveDirection
    let height = p.waveHeight
    let length = p.waveLength
    const wind = p.followWind
      ? skyState.wind
      : undefined
    if (wind) {
      from = wind.from
      // Higher and longer in a stronger wind: the props' are for about 6 m/s
      height *= MathUtils.clamp(wind.speed / 6, 0.15, 3)
      length *= MathUtils.clamp(0.6 + wind.speed / 15, 0.6, 2.5)
    }

    const sea = this.sea
    if (!sea.started) {
      Object.assign(sea, { started: true, from, height, length })
    }
    else {
      const ease = 1 - Math.exp(-delta / SEA_EASE)
      // The short way round
      sea.from += (MathUtils.euclideanModulo(from - sea.from + 180, 360) - 180) * ease
      sea.height += (height - sea.height) * ease
      sea.length += (length - sea.length) * ease
    }

    // The shore is wet as high as the waves reach: up at once when they grow, drying down slowly when they calm
    const reach = sea.height * SPECTRUM.reduce((sum, [, , share]) => sum + share, 0) / 2
    this.wetLine = Math.max(reach, this.wetLine - delta * Math.max(this.wetLine, 0.05) / SHORE_DRYING)
    this.uniforms.wetLine.value = this.wetLine

    SPECTRUM.forEach(([lengthShare, turn, heightShare], i) => {
      // Travelling away from the bearing they come from
      const towards = MathUtils.degToRad(sea.from + 180 + turn)
      const k = 2 * Math.PI / Math.max(sea.length * lengthShare, 0.05)
      this.uniforms.waves[i]!.value.set(Math.sin(towards), -Math.cos(towards), sea.height * heightShare / 2, k)
      const phase = this.uniforms.phases[i]!
      const speed = Math.sqrt(GRAVITY * k) * p.waveSpeed
      this.uniforms.speeds[i]!.value = speed
      phase.value = (phase.value + speed * delta) % (Math.PI * 2000)
    })
  }

  private frame(delta: number) {
    this.uniforms.time.value += delta
    if (this.reflection) {
      this.reflection.target.position.set(this.position.x, this.position.y, this.position.z)
      // Terrains come and go: each put on the reflection's layer too
      this.terrainScan -= delta
      if (this.terrainScan <= 0) {
        this.terrainScan = TERRAIN_SCAN
        for (const terrain of worldTerrains())
          terrain.instance.layers.enable(WATER_REFLECTION_LAYER)
      }
    }
    this.updateWaves(delta)
    const world = Game.instance().world?.entities.items.values() ?? []
    this.pushPoints.set(collectPushPoints(world, this.extraPushPoints, MAX_PUSH_POINTS))
    // The rings stay under the camera, moved in whole steps of their spacing there so the near vertices don't swim
    // through the waves. The shader clips them to the water's extent
    const p = this.props
    const camera = Game.instance().camera.worldPosition
    const step = Math.max(p.detail, 0.05)
    this.mesh.position.set(Math.round(camera.x / step) * step, this.position.y, Math.round(camera.z / step) * step)
    const u = this.uniforms
    u.center.value.copy(this.mesh.position)
    u.spacing.value = step
    const [minX, minZ, maxX, maxZ] = shapeBounds(p.shape)
    u.extentMin.value.set(this.position.x + minX, this.position.z + minZ)
    u.extentMax.value.set(this.position.x + maxX, this.position.z + maxZ)
    p.shape.forEach(([x, z], i) => u.shapePoints[i]!.set(this.position.x + x, this.position.z + z))
    u.shapeCount.value = p.shape.length
    u.level.value = this.position.y
    u.bounded.value = p.followCamera
      ? 0
      : 1
  }

  private properties(): PropertyField[] {
    const p = this.props
    const slider = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void): PropertyField => ({
      type: 'slider',
      label,
      min,
      max,
      step,
      getValue: get,
      setValue: set,
    })
    const look = (apply: () => void) => {
      apply()
      this.applyLook()
    }
    return [
      {
        type: 'select',
        label: 'outline',
        options: () => [
          { value: '', label: `${p.shape.length} points: drag them, Delete one…` },
          { value: 'add', label: 'Add a point (on the longest edge)' },
          { value: 'square', label: 'Reset to a square' },
        ],
        getValue: () => '',
        setValue: (v) => {
          if (v === 'add')
            addShapePoint(p.shape, longestEdge(p.shape))
          else if (v === 'square')
            p.shape = squareShape(Math.max(...shapeBounds(p.shape).map(Math.abs)) * 2 || 40)
          else
            return
          this.shapeChanged()
          this.handles?.rebuild()
        },
      },
      slider('detail near the camera (m)', 0.1, 4, 0.05, () => p.detail, (v) => {
        p.detail = v
        this.rebuild()
      }),
      {
        type: 'checkbox',
        label: 'follow camera (ocean)',
        getValue: () => p.followCamera,
        setValue: (v) => { p.followCamera = v },
      },
      {
        type: 'color',
        label: 'deep colour',
        getValue: () => p.deepColor,
        setValue: v => look(() => p.deepColor = v),
      },
      {
        type: 'color',
        label: 'shallow colour',
        getValue: () => p.shallowColor,
        setValue: v => look(() => p.shallowColor = v),
      },
      slider('clarity (m)', 0.1, 30, 0.1, () => p.clarity, v => look(() => p.clarity = v)),
      slider('wave height (m)', 0, 5, 0.01, () => p.waveHeight, (v) => { p.waveHeight = v }),
      slider('wave length (m)', 0.5, 100, 0.1, () => p.waveLength, (v) => { p.waveLength = v }),
      slider('wave speed', 0, 3, 0.01, () => p.waveSpeed, v => look(() => p.waveSpeed = v)),
      slider('waves from (deg)', 0, 360, 1, () => p.waveDirection, (v) => { p.waveDirection = v }),
      slider('choppiness', 0, 1, 0.01, () => p.choppiness, v => look(() => p.choppiness = v)),
      slider('ripples', 0, 1, 0.01, () => p.ripples, v => look(() => p.ripples = v)),
      {
        type: 'checkbox',
        label: 'follow the Wind',
        getValue: () => p.followWind,
        setValue: (v) => { p.followWind = v },
      },
      {
        type: 'checkbox',
        label: 'foam',
        getValue: () => p.foam,
        setValue: v => look(() => p.foam = v),
      },
      slider('foam width (m)', 0, 3, 0.01, () => p.foamWidth, v => look(() => p.foamWidth = v)),
      slider('roughness', 0, 1, 0.01, () => p.roughness, v => look(() => p.roughness = v)),
      slider('refraction', 0, 0.2, 0.001, () => p.refraction, v => look(() => p.refraction = v)),
      {
        type: 'checkbox',
        label: 'reflect clouds',
        getValue: () => p.reflectClouds,
        setValue: v => look(() => p.reflectClouds = v),
      },
      {
        type: 'checkbox',
        label: 'reflect terrain (costs a pass)',
        getValue: () => p.reflectTerrain,
        setValue: (v) => {
          p.reflectTerrain = v
          this.remakeMaterial()
        },
      },
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    Game.instance().off('beforeRender', this.onFrame)
    this.stopUnderwater()
    this.stopShore()
    this.handles?.dispose()
    this.dropReflection()
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
    super.destroy()
  }
}
