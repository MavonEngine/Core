import type { Camera, RenderTarget, Texture } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SkyPart } from './skySystem'
import * as tsl from 'three/tsl'
import { ACESFilmicToneMapping, BackSide, BoxGeometry, Mesh, NodeMaterial, NoToneMapping, PMREMGenerator, Scene, Vector3 } from 'three/webgpu'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { skyRadiance, sunIlluminanceNode, transmittanceFromCamera } from './air'
import { readProps, slider } from './props'
import { skySystem } from './skySystem'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const {
  acos,
  cameraPosition,
  cameraProjectionMatrix,
  clamp,
  cross,
  dot,
  float,
  floor,
  Fn,
  fract,
  If,
  length,
  max,
  min,
  mix,
  modelViewMatrix,
  normalize,
  positionLocal,
  positionWorld,
  select,
  sin,
  smoothstep,
  sqrt,
  uniform,
  vec3,
  vec4,
} = tsl as any
type N = any

export interface SkyProps {
  /**
   * The sky's brightness against the sun's: 1 as the air scatters it. The real sky is dim beside a sunlit surface, and
   * without an eye's adaptation it looks dark: 2.5 gives the blue it seems to have
   */
  brightness: number
  /** The sun's and the moon's discs, times their real size */
  discSize: number
  /** How bright the stars are at night, 0 for none */
  stars: number
  /** Light the scene with the sky (an environment map of it, made again as the sun moves): in place of the Sun's ambient */
  lightScene: boolean
  /**
   * The scene's exposure, when the Sky turned tone mapping on (the scene had none): 1 shows a white surface in full sun
   * nearly white, whatever the sun's intensity
   */
  exposure: number
}

export const SKY_DEFAULTS: SkyProps = {
  brightness: 2.5,
  discSize: 2,
  stars: 1,
  lightScene: true,
  exposure: 1,
}

/** The sun's angular radius (rad) */
const SUN_RADIUS = 0.00465
/** The moon's surface, against a white one */
const MOON_ALBEDO = 0.12
/**
 * The moon drawn this much brighter than the real one: the exposure doesn't adapt to the night as an eye does, and at the
 * day's it would be a dim grey
 */
const MOON_GLOW = 20
/** The tone mapping's exposure for exposure 1, times the sun's intensity: ACES maps a sunlit white to nearly white */
const EXPOSURE_TIMES_SUN = 1.8
/** The environment map is made again once the sun has moved this far (rad), or the daylight changed this much */
const RECAPTURE = { angle: 0.4 * Math.PI / 180, daylight: 0.02, every: 0.2 }

/** Pseudo-random 0..1 for a cell of the star field */
const hash = (p: N, k: N) => fract(sin(dot(p, k)).mul(43758.5453))

/** The star field in direction `s` (the stars' own frame): points of light in a few thousand cells, a few bright */
function starField(s: N) {
  const p = s.mul(180).toVar()
  const cell = floor(p).toVar()
  const h = vec3(hash(cell, vec3(127.1, 311.7, 74.7)), hash(cell, vec3(269.5, 183.3, 246.1)), hash(cell, vec3(113.5, 271.9, 124.6))).toVar()
  const keep = hash(cell, vec3(12.9, 78.2, 37.7)).toVar()
  const d = length(p.sub(cell.add(h.mul(0.8).add(0.1)))).toVar()
  const size = mix(0.04, 0.09, keep)
  const glow = smoothstep(size, 0, d).mul(smoothstep(0.82, 1, keep)).toVar()
  // A few blue-white, a few warm
  const tint = mix(vec3(1, 0.85, 0.7), vec3(0.75, 0.85, 1), h.x)
  return tint.mul(glow).mul(glow).mul(mix(0.6, 6, max(keep.sub(0.82).div(0.18), 0).pow(4)))
}

/**
 * The sky: a dome around the camera with the air's colours (the Atmosphere's air, or a clear day's), the sun's disc, the
 * moon's lit by the sun as its phase has it, and stars turning around the pole at night. It lights the scene too (an
 * environment map of itself, made again as the sun moves) unless `lightScene` is off, and turns on tone mapping when the
 * scene had none, since its light is HDR.
 */
export default class Sky extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: SkyProps
  readonly dome: Mesh<BoxGeometry, NodeMaterial>
  private uniforms = {
    discSize: uniform(SKY_DEFAULTS.discSize),
    stars: uniform(SKY_DEFAULTS.stars),
    showDiscs: uniform(1),
  }

  private toneMappingBefore?: { toneMapping: number, exposure: number }
  private environmentBefore?: Texture | null
  private environment?: RenderTarget
  private captured = {
    sun: new Vector3(),
    daylight: -1,
    brightness: -1,
    wait: 0,
  }

  /** Null when there's a Sky in the scene already */
  static create(position: Vector3, props?: Record<string, unknown>): Sky | null {
    if (skySystem.get('sky')) {
      Game.instance().logger?.warn('There is a Sky in the scene already')
      return null
    }
    return new Sky(position, props)
  }

  private constructor(position: Vector3, props?: Record<string, unknown>) {
    super(undefined, position)
    this.props = readProps(SKY_DEFAULTS, props)
    this.uniforms.discSize.value = this.props.discSize
    this.uniforms.stars.value = this.props.stars

    this.dome = new Mesh(new BoxGeometry(10, 10, 10), this.domeMaterial())
    this.dome.name = 'Sky'
    this.dome.frustumCulled = false
    this.dome.renderOrder = -1
    this.dome.castShadow = false
    this.dome.receiveShadow = false
    Game.instance().scene.add(this.dome)

    const renderer = Game.instance().renderer
    if (renderer.instance.toneMapping === NoToneMapping) {
      this.toneMappingBefore = { toneMapping: renderer.instance.toneMapping, exposure: renderer.instance.toneMappingExposure }
      renderer.instance.toneMapping = ACESFilmicToneMapping
      renderer.pipeline.needsUpdate = true
    }

    skySystem.add('sky', this)
    this.applyBrightness()
    this.setLightScene(this.props.lightScene)
    this.registerEditorHelper(position, 'Sky', {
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
    return { prefab: 'Sky', props: this.props }
  }

  /** The dome: on the far plane, the air's light in the view's direction, the discs and the stars */
  private domeMaterial() {
    const material = new NodeMaterial()
    material.side = BackSide
    material.depthWrite = false
    material.fog = false
    material.lights = false
    const reversed = Game.instance().renderer.instance.reversedDepthBuffer
    material.vertexNode = Fn(() => {
      const clip = cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(positionLocal, 1))).toVar()
      // On the far plane (reversed depth: 1 near, 0 far)
      return vec4(clip.xy, reversed
        ? float(0)
        : clip.w, clip.w)
    })()

    const { discSize, stars, showDiscs } = this.uniforms
    const { sunDirection, moonDirection, daylight, starRotation } = skySystem.uniforms as N
    material.fragmentNode = Fn(() => {
      const rd = normalize(positionWorld.sub(cameraPosition)).toVar()
      // Below the horizon the air's model shows the planet's ground, one flat colour out to a hard line, past the
      // scene's edge. On screen the horizon's sky carries on down instead, a little darker the lower, so the scene's
      // edge fades into the haze. The environment map (captured without the discs) keeps the ground: light from below
      // stays dimmer than from above
      const onScreen = showDiscs.greaterThan(0.5)
      const horizonward = normalize(vec3(rd.x, max(rd.y, 0.004), rd.z))
      const L = select(onScreen, skyRadiance(horizonward).mul(mix(float(1), float(0.6), smoothstep(0, -0.5, rd.y))), skyRadiance(rd)).toVar()
      const above = smoothstep(-0.03, 0.02, rd.y).toVar()
      const through = transmittanceFromCamera(rd).toVar()
      const night = float(1).sub(daylight).toVar()

      // Night: a faint glow of the air, bluer and brighter towards the horizon, more under a high moon
      const moonUp = smoothstep(-0.05, 0.2, moonDirection.y)
      const phase = float(1).sub(skySystem.uniforms.moonAge.mul(Math.PI * 2).cos()).mul(0.5)
      const glow = mix(vec3(0.0004, 0.0006, 0.0012), vec3(0.0012, 0.0018, 0.0032), float(1).sub(max(rd.y, 0)).pow(4))
      const moonSky = vec3(0.006, 0.009, 0.016).mul(moonUp).mul(phase).mul(float(1).add(max(dot(rd, moonDirection), 0).pow(8).mul(3)))
      L.addAssign(glow.add(moonSky).mul(night).mul(sunIlluminanceNode).mul(above.mul(0.8).add(0.2)))

      // Stars, turning with the sky, dimmed by the air low down
      If(stars.greaterThan(0), () => {
        const s = starRotation.mul(vec4(rd, 0)).xyz
        L.addAssign(starField(s).mul(stars).mul(night.pow(2)).mul(through).mul(above))
      })

      If(showDiscs.greaterThan(0.5), () => {
        // The sun's disc, limb-darkened, as bright in all as the real one
        const radius = discSize.mul(SUN_RADIUS).toVar()
        const cosSun = dot(rd, sunDirection).toVar()
        If(cosSun.greaterThan(radius.cos()), () => {
          const r = acos(clamp(cosSun, -1, 1)).div(radius)
          const centre = sqrt(max(float(1).sub(r.mul(r)), 0))
          const disc = through.mul(float(1).sub(float(0.6).mul(float(1).sub(centre)))).div(radius.mul(radius).mul(Math.PI))
          L.addAssign(disc.mul(sunIlluminanceNode))
        })
        // The moon: a sphere lit by the sun, its dark side faintly by the earth
        const cosMoon = dot(rd, moonDirection).toVar()
        If(cosMoon.greaterThan(radius.cos()), () => {
          const side = normalize(cross(moonDirection, vec3(0, 1, 0.001))).toVar()
          const up = cross(side, moonDirection).toVar()
          const offset = rd.sub(moonDirection.mul(cosMoon)).div(radius.sin()).toVar()
          const x = dot(offset, side)
          const y = dot(offset, up)
          const z = sqrt(max(float(1).sub(x.mul(x)).sub(y.mul(y)), 0))
          const normal = side.mul(x).add(up.mul(y)).sub(moonDirection.mul(z)).toVar()
          const lit = max(dot(normal, sunDirection), 0).add(0.004)
          const face = float(1).sub(smoothstep(0.92, 1, length(vec3(x, y, 0)))).toVar()
          // A lit lunar surface is about as bright as the sunlit ground times its albedo
          L.assign(mix(L, through.mul(lit).mul(MOON_ALBEDO / Math.PI).mul(sunIlluminanceNode).mul(MOON_GLOW), face))
        })
      })
      // The sun's disc stays within half floats
      return vec4(min(L, vec3(6e4)), 1)
    })()
    return material
  }

  /** The sky's brightness against the sun's (see SkyProps.brightness) */
  setBrightness(brightness: number): void {
    this.props.brightness = Math.max(0, brightness)
    this.applyBrightness()
  }

  private applyBrightness() {
    skySystem.skyLuminance = this.props.brightness
  }

  private setLightScene(on: boolean) {
    const scene = Game.instance().scene
    skySystem.skyLightsScene = on
    if (on) {
      if (this.environmentBefore === undefined)
        this.environmentBefore = scene.environment
      this.captured.daylight = -1
    }
    else {
      if (this.environment && scene.environment === this.environment.texture)
        scene.environment = this.environmentBefore ?? null
      this.environment?.dispose()
      this.environment = undefined
      this.environmentBefore = undefined
    }
  }

  frame(delta: number, camera: Camera): void {
    const luts = skySystem.luts
    if (!luts)
      return
    luts.drawSkyView()
    camera.getWorldPosition(this.dome.position)
    const far = (camera as { far?: number }).far ?? 1000
    this.dome.scale.setScalar(Math.min(far * 0.05, 100))

    if (this.toneMappingBefore)
      Game.instance().renderer.instance.toneMappingExposure = this.props.exposure * EXPOSURE_TIMES_SUN / Math.max(skySystem.sunIntensity, 1e-3)
    if (this.props.lightScene)
      this.recapture(delta)
  }

  /** The environment map again, once the sun has moved enough to show */
  private recapture(delta: number) {
    const c = this.captured
    c.wait -= delta
    const moved = c.daylight < 0
      || c.sun.angleTo(skySystem.sunDirection) > RECAPTURE.angle
      || Math.abs(c.daylight - skySystem.daylight) > RECAPTURE.daylight
      || c.brightness !== this.props.brightness
    if (!moved || (c.wait > 0 && c.daylight >= 0))
      return
    c.sun.copy(skySystem.sunDirection)
    c.daylight = skySystem.daylight
    c.brightness = this.props.brightness
    c.wait = RECAPTURE.every

    const renderer = Game.instance().renderer.instance
    const pmrem = new PMREMGenerator(renderer)
    const scene = new Scene()
    const dome = new Mesh(this.dome.geometry, this.dome.material)
    scene.add(dome)
    // Without the discs: the sun light is the sun
    this.uniforms.showDiscs.value = 0
    const target = pmrem.fromScene(scene, 0, 0.1, 100)
    this.uniforms.showDiscs.value = 1
    pmrem.dispose()

    this.environment?.dispose()
    this.environment = target
    Game.instance().scene.environment = target.texture
  }

  private properties(): PropertyField[] {
    const p = this.props
    return [
      slider('brightness', 0, 4, 0.01, () => p.brightness, (v) => {
        p.brightness = v
        this.applyBrightness()
      }),
      slider('disc size', 1, 10, 0.1, () => p.discSize, (v) => {
        p.discSize = v
        this.uniforms.discSize.value = v
      }),
      slider('stars', 0, 4, 0.05, () => p.stars, (v) => {
        p.stars = v
        this.uniforms.stars.value = v
      }),
      {
        type: 'checkbox',
        label: 'light the scene',
        getValue: () => p.lightScene,
        setValue: (v) => {
          p.lightScene = v
          this.setLightScene(v)
        },
      },
      slider('exposure', 0.05, 4, 0.01, () => p.exposure, (v) => {
        p.exposure = v
      }),
    ]
  }

  update(_delta: number): void {}

  destroy(): void {
    this.setLightScene(false)
    skySystem.remove('sky', this)
    this.dome.removeFromParent()
    this.dome.geometry.dispose()
    this.dome.material.dispose()
    const before = this.toneMappingBefore
    if (before) {
      const renderer = Game.instance().renderer
      renderer.instance.toneMapping = before.toneMapping as typeof NoToneMapping
      renderer.instance.toneMappingExposure = before.exposure
      renderer.pipeline.needsUpdate = true
    }
    super.destroy()
  }
}
