import type { Camera, Node, NodeBuilder, NodeFrame, PassNode, PerspectiveCamera, TextureNode } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { Float, Vec2, Vec3, Vec4 } from '../../Shaders/Nodes/types'
import type { CloudLayer } from './skyState'
import type { SkyPart } from './skySystem'
import * as tsl from 'three/tsl'
import { ClampToEdgeWrapping, Color, Data3DTexture, DataTexture, HalfFloatType, LinearFilter, Matrix4, NodeUpdateType, RedFormat, RenderTarget, RepeatWrapping, RGBAFormat, Texture, Node as ThreeNode, UnsignedByteType, Vector2, Vector3 } from 'three/webgpu'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { findSky } from '../../Scene/environmentSun'
import { retype } from '../../Shaders/Nodes/types'
import GameObject from '../../World/GameObject'
import { aerialPerspective } from './air'
import { CELL_MAP_SIZE } from './cloudCells'
import { cloudDensityAt, cloudNoise, cloudSlab, cloudTransmittance, FLAT_THICKNESS, flatHeight, NOISE_SIZE, SIGMA } from './cloudNoise'
import { readProps, slider } from './props'
import { drawQuad, quadMaterial } from './quad'
import { CLOUD_LAYER_DEFAULTS, skyState } from './skyState'
import { skySystem } from './skySystem'

const {
  abs,
  array,
  Break,
  clamp,
  dot,
  exp,
  float,
  floor,
  Fn,
  getViewPosition,
  If,
  int,
  length,
  log,
  Loop,
  max,
  min,
  mix,
  mod,
  normalize,
  passTexture,
  pow,
  screenCoordinate,
  select,
  smoothstep,
  step,
  texture,
  texture3D,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  renderGroup,
} = tsl

/** volumetric: raymarched 3D clouds; flat: one textured sheet (much cheaper); off: none, and no shadows */
export type CloudMode = 'volumetric' | 'flat' | 'off'

/**
 * The layer (game state, see skyState: mode, base and top, coverage, how far each cloud's base moves up or down) and how
 * it's drawn
 */
export interface CloudsProps extends CloudLayer {
  /** Their shadows on what's under them (the world's sun light must cast shadows) */
  shadows: boolean
  /** The share of the screen's resolution the clouds are marched at */
  resolution: number
  /** How far out they're drawn (m) */
  maxDistance: number
  /** How far from the camera their shadows reach (m): the shadow map's half-width, faded out over its last 16% */
  shadowDistance: number
  /** The shadow map's texels a side (512, 1024 or 2048): its detail is 2 * shadowDistance / shadowResolution m */
  shadowResolution: number
}

/** the shadow map sizes to pick from */
export const CLOUD_SHADOW_RESOLUTIONS = [512, 1024, 2048]

export const CLOUDS_DEFAULTS: CloudsProps = {
  ...CLOUD_LAYER_DEFAULTS,
  shadows: true,
  resolution: 1,
  maxDistance: 15000,
  shadowDistance: 10000,
  shadowResolution: 1024,
}

/** the layer's settings, shared by its shaders (one cloud layer per game) */
const config = {
  ...CLOUDS_DEFAULTS,
  /** and at most this many pixels (1080p's): a 4K screen has 4x as many, and the march costs per pixel */
  maxPixels: 1920 * 1080,
  /** the march's blur radius in its pixels; taps across a jump in scene distance don't count */
  blur: 4,
  /** faded out from fadeStart over roughly fadeLength (m) */
  fadeStart: 3000,
  fadeLength: 3500,
}
/** the shadow map's frames between updates (its size and reach are the props') */
const SHADOW = { interval: 4 }
/** where the layer's clouds can be, variation included */
const slab = () => cloudSlab(config, skyState.cloudCells)
/** flat mode: a single sheet at mid-layer, treated as this thick (m) for opacity and shadows */
const FLAT = {
  height: () => flatHeight(config),
  thickness: FLAT_THICKNESS,
}
/** the light's direction for the shadow map: never lower than this, so the map stays finite at dusk */
const MIN_LIGHT_Y = 0.08

/** the noise (cloudNoise) as a texture, made with the first Clouds and kept */
let noise: Data3DTexture | undefined

function noiseTexture(): Data3DTexture {
  if (noise)
    return noise
  noise = new Data3DTexture(cloudNoise(), NOISE_SIZE, NOISE_SIZE, NOISE_SIZE)
  noise.format = RedFormat
  noise.minFilter = LinearFilter
  noise.magFilter = LinearFilter
  noise.wrapS = RepeatWrapping
  noise.wrapT = RepeatWrapping
  noise.wrapR = RepeatWrapping
  noise.unpackAlignment = 1
  noise.needsUpdate = true
  return noise
}
const noiseNode = texture3D(new Data3DTexture(new Uint8Array(1), 1, 1, 1)) as TextureNode
/** the noise at p (in repeats), unfiltered across mips (it has none): also inside loops and branches */
const sampleNoise = (p: Vec3) => noiseNode.sample(p).level(float(0)).r

/**
 * the game's cloud cells (cloudCells.ts: skyState.useCloudCells) as a texture over the world: the coverage they bring
 * (r), their own base and top as shares of low..high, times (a) how much a cell's own heights hold there
 */
const cellsNode = texture(new DataTexture(new Uint8Array(4), 1, 1, RGBAFormat, UnsignedByteType)) as TextureNode
const cells = {
  /** the map's corner (x, z) and side (m) */
  origin: uniform(new Vector2()),
  extent: uniform(1),
  /** the heights' range (m) */
  low: uniform(0),
  high: uniform(1),
  /** 1 while there's a map, 0 not */
  on: uniform(0),
}
/** the cells at xz: the map's, nothing outside it (its edge texels are nothing) */
const cellsAt = (xz: Vec2) => cellsNode.sample(xz.sub(cells.origin).div(cells.extent)).level(float(0)).mul(cells.on)
/** where the clouds can be (m): the layer's slab and the cells' heights (cloudSlab); the march and the shadow map's */
const bounds = {
  bottom: uniform(0),
  top: uniform(1),
}

/** skyState's cells into the texture the shaders read */
function uploadCells(): void {
  const map = skyState.cloudCells
  if (!map) {
    cells.on.value = 0
    return
  }
  // the last map's texture, written over (the game updates its cells a few times a second), else a new one (not the
  // 1-texel stand-in the shaders were built with)
  const old = cellsNode.value as DataTexture
  const reuse = old.isDataTexture && (old.image as { width?: number }).width === CELL_MAP_SIZE
  const bytes = reuse
    ? old.image.data as Uint8Array
    : new Uint8Array(map.data.length)
  for (let k = 0; k < bytes.length; k++)
    bytes[k] = Math.round(map.data[k]! * 255)
  const tex = reuse
    ? old
    : new DataTexture(bytes, CELL_MAP_SIZE, CELL_MAP_SIZE, RGBAFormat, UnsignedByteType)
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = ClampToEdgeWrapping
  tex.wrapT = ClampToEdgeWrapping
  tex.unpackAlignment = 1
  tex.needsUpdate = true
  cellsNode.value = tex
  cells.origin.value.set(map.x0, map.z0)
  cells.extent.value = map.extent
  cells.low.value = map.low
  cells.high.value = map.high
  cells.on.value = 1
}

// The density fields below mirror cloudDensityAt (cloudNoise.ts), which the game uses on the CPU: change one, change both

/** the density fields' inputs (shared by the march, the shadow map and every pass reading them) */
const field = {
  windOffset: uniform(new Vector3()),
  base: uniform(config.base),
  top: uniform(config.top),
  variation: uniform(config.variation),
  coverage: uniform(config.coverage),
  time: uniform(0),
  flatHeight: uniform(FLAT.height()),
}

function remap(v: Float, from: Float | number, to: Float | number, c: number, d: number) {
  // One type each, as three's overloads want: a number becomes a float constant, as TSL would make it
  const a = typeof from === 'number'
    ? float(from)
    : from
  const b = typeof to === 'number'
    ? float(to)
    : float(to)
  return float(c).add(v.sub(a).div(b.sub(a)).mul(d - c))
}

/** the clouds' density at p (0..1) */
const density = Fn(([p]: [Vec3]) => {
  const result = float(0).toVar()
  const q = p.add(field.windOffset).toVar()
  // the cells here: their coverage, and their own base and top where they have them (cellHeightsShare)
  const cell = cellsAt(p.xz).toVar()
  const w = max(cell.a, 1e-3)
  const m = clamp(cell.a.mul(2), 0, 1).toVar()
  const span = cells.high.sub(cells.low)
  const base = mix(field.base, cells.low.add(span.mul(cell.g.div(w))), m).toVar()
  const top = max(mix(field.top, cells.low.add(span.mul(cell.b.div(w))), m), base.add(1)).toVar()
  // per-cloud height (a field at about one cloud's size): bases move by up to `variation`, tops by half
  const shift = clamp(sampleNoise(vec3(q.xz.div(2000), 0.71)).sub(0.5).mul(4), -1, 1).mul(field.variation).mul(float(1).sub(m.mul(0.7))).toVar()
  const h = clamp(p.y.sub(base).sub(shift).div(top.sub(base).sub(shift.mul(0.5))), 0, 1).toVar()
  const profile = smoothstep(0, 0.12, h).mul(float(1).sub(smoothstep(0.45, 1, h))).toVar() // flat-ish bases, rounded tops
  If(profile.greaterThan(0), () => {
    const coverage = sampleNoise(vec3(q.xz.div(16000), 0.37))
    const shape = sampleNoise(q.div(1800).add(vec3(0, field.time.mul(0.00002), 0)))
    // the layer's own, or more where the game wants clouds (its cells: in world space, not carried by the wind)
    const c = max(clamp(remap(coverage, 0.25, 0.75, 0, 1), 0, 1).mul(field.coverage).mul(1.6), cell.r).toVar()
    const d = remap(shape.mul(profile), float(1).sub(c), 1, 0, 1).toVar()
    If(d.greaterThan(0), () => {
      const detail = sampleNoise(q.div(380).add(vec3(field.time.mul(0.00005))))
      d.subAssign(float(1).sub(detail).mul(0.22).mul(float(1).sub(h.mul(0.5))))
      result.assign(clamp(d.mul(3), 0, 1)) // steep ramp: crisp cumulus edges instead of mist
    })
  })
  return result
})

/** flat mode: the same fields sampled on one sheet, without the height profile */
const density2D = Fn(([xz]: [Vec2]) => {
  const result = float(0).toVar()
  const q = vec3(xz.x, field.flatHeight, xz.y).add(field.windOffset).toVar()
  const coverage = sampleNoise(vec3(q.xz.div(16000), 0.37))
  const shape = sampleNoise(q.div(1800))
  const c = max(clamp(remap(coverage, 0.25, 0.75, 0, 1), 0, 1).mul(field.coverage).mul(1.6), cellsAt(xz).r).toVar()
  const d = remap(shape, float(1).sub(c), 1, 0, 1).toVar()
  If(d.greaterThan(0), () => {
    const detail = sampleNoise(q.div(380).add(vec3(field.time.mul(0.00005))))
    d.subAssign(float(1).sub(detail).mul(0.22))
    result.assign(clamp(d.mul(3), 0, 1))
  })
  return result
})

/** what every lit material reads for the clouds' shadows (shared, so updates reach all of them) */
export const cloudShadowUniforms = {
  map: texture(new Texture()) as TextureNode,
  origin: uniform(new Vector2()).setGroup(renderGroup),
  extent: uniform(CLOUDS_DEFAULTS.shadowDistance).setGroup(renderGroup),
  slab: uniform(new Vector2(slab().bottom, slab().top)).setGroup(renderGroup),
  /** towards the light, never lower than MIN_LIGHT_Y */
  lightDir: uniform(new Vector3(0, 1, 0)).setGroup(renderGroup),
  /** 1: the clouds shade what's under them, 0: not */
  strength: uniform(0).setGroup(renderGroup),
  /**
   * how far the wind has moved the clouds since the map was drawn (m, x and z: the wind offset now less then's): it's
   * drawn every SHADOW.interval frames, and looked up this much further on, so the shadows move every frame with them
   */
  drift: uniform(new Vector2()).setGroup(renderGroup),
}

/**
 * Optical depth from the top of the layer down to a point, looked up in the shadow map. Each texel is a ray of light,
 * indexed where it crosses the layer's bottom; RGBA hold the depth at 1/4..4/4 of the way down. -1 outside the map.
 */
const cloudOpticalDepth = Fn(([p]: [Vec3]) => {
  const { map, origin, extent, slab: s, lightDir } = cloudShadowUniforms
  const result = float(0).toVar()
  If(p.y.lessThan(s.y), () => {
    const q = p.xz.sub(lightDir.xz.mul(p.y.sub(s.x)).div(lightDir.y))
    const at = q.add(cloudShadowUniforms.drift).sub(origin).div(extent.mul(2)).add(0.5).toVar()
    const edge = max(abs(at.x.sub(0.5)), abs(at.y.sub(0.5))).toVar()
    If(edge.greaterThan(0.5), () => {
      result.assign(-1)
    }).Else(() => {
      const od = map.sample(at).level(float(0)).toVar()
      const f = clamp(s.y.sub(p.y).div(s.y.sub(s.x)), 0, 1).mul(4).toVar()
      const v = select(f.lessThan(1), od.r.mul(f), select(f.lessThan(2), mix(od.r, od.g, f.sub(1)), select(f.lessThan(3), mix(od.g, od.b, f.sub(2)), mix(od.b, od.a, f.sub(3)))))
      result.assign(v.mul(float(1).sub(smoothstep(0.42, 0.5, edge)))) // fade out towards the border
    })
  })
  return result
})

/** the renderer that draws the clouds' shadow map: another one's materials have none to read */
let cloudRenderer: unknown

/**
 * How much of the sun (or the moon) gets through the clouds to `world` (0..1). The world's sun light multiplies its
 * light by it while the Clouds are in (skySystem's sunShadow); a material lit some other way can use it too. 1 in any renderer
 * but the game's: the shadow map is the game renderer's render target
 */
export function cloudSunlight(world: Vec3): Float {
  return Fn((builder: { renderer: unknown }) => builder.renderer === cloudRenderer
    ? exp(max(cloudOpticalDepth(world), 0).mul(-SIGMA).mul(cloudShadowUniforms.strength))
    : float(1))()
}

function shadowMapPass() {
  return quadMaterial(() => {
    const bottom = bounds.bottom
    const top = bounds.top
    const xz = cloudShadowUniforms.origin.add(uv().sub(0.5).mul(2).mul(cloudShadowUniforms.extent))
    const q = vec3(xz.x, bottom, xz.y).toVar()
    const light = cloudShadowUniforms.lightDir
    const len = top.sub(bottom).div(light.y).toVar()
    const ds = len.div(16).toVar()
    const od = float(0).toVar()
    const out = vec4(0).toVar()
    Loop(16, ({ i }) => {
      od.addAssign(density(q.add(light.mul(len.sub(float(i).add(0.5).mul(ds))))).mul(ds)) // from the top down
      If(i.equal(3), () => {
        out.r.assign(od)
      })
      If(i.equal(7), () => {
        out.g.assign(od)
      })
      If(i.equal(11), () => {
        out.b.assign(od)
      })
    })
    out.a.assign(od)
    return out
  })
}

function flatShadowPass() {
  return quadMaterial(() => {
    const xz = cloudShadowUniforms.origin.add(uv().sub(0.5).mul(2).mul(cloudShadowUniforms.extent))
    return vec4(density2D(xz).mul(FLAT.thickness)) // the same depth at every height
  })
}

/** a 4x4 Bayer matrix: every 4x4 block holds all 16 offsets, so the blur (wider than the block) averages them out evenly */
const BAYER = Array.from({ length: 16 }, (_, i) => {
  const x = i % 4
  const y = Math.floor(i / 4)
  return ((((x ^ y) & 1) * 8 + (y & 1) * 4 + (((x ^ y) >> 1) & 1) * 2 + ((y >> 1) & 1)) + 0.5) / 16
})

/** The sun's (or the moon's) light colour as a vec3, which a colour node is in the shader */
const sunColor = () => retype<'vec3'>(skySystem.uniforms.lightColor)
/** The direct light's colour (HDR) at intensity 1, for a cloud's sunlit side: matched to a clear day's sky under ACES */
const LIGHT_GAIN = vec3(1.33, 1.26, 1.17)
const AMBIENT_LOW = vec3(1.25, 1.45, 1.75).div(4.2)
const AMBIENT_HIGH = vec3(2.6, 2.8, 3.1).div(4.2)
/** How much brighter a cloud's sky light is than the HDRI's average sky: it's lit from all round, inside and out */
const ENVIRONMENT_GAIN = 1.5
const hg = (c: Float, g: number) => float(1 - g * g).div(pow(float(1 + g * g).sub(c.mul(2 * g)), 1.5).mul(4 * 3.14159))

/** the screen passes' view: the game camera's (the pipeline's own quad has a camera of its own) */
const view = {
  camPos: uniform(new Vector3()),
  projInv: uniform(new Matrix4()),
  camWorld: uniform(new Matrix4()),
  maxDistance: uniform(config.maxDistance),
  depthTexel: uniform(new Vector2()),
  /** the sky's light on the clouds: its brightness and colour now */
  skyLight: uniform(new Color(1, 1, 1)),
  /**
   * An HDRI's sky light (the scene's environment map, when it's one whose pixels can be read and the Sky doesn't light
   * the scene): from above and around the horizon, times its intensity. `fromEnvironment` 1 while it's used
   */
  environmentAbove: uniform(new Color()),
  environmentHorizon: uniform(new Color()),
  fromEnvironment: uniform(0),
}

/**
 * The sky's light on a cloud at `h` (0 its underside, 1 its top): an HDRI's in the scene, the Sky and Sun's own otherwise
 */
function skyAmbient(h: Float | number): Vec3 {
  const own = mix(AMBIENT_LOW.mul(0.55), AMBIENT_HIGH, h).mul(view.skyLight).mul(0.5)
  // A cloud gathers the sky's light from all round, more than a surface facing it does
  const fromMap = mix(view.environmentHorizon.mul(0.55), view.environmentAbove, h).mul(ENVIRONMENT_GAIN)
  return select(view.fromEnvironment.greaterThan(0.5), fromMap, own)
}

/** the haze between the camera and `p`, when the Atmosphere draws it; none without */
function haze(p: Vec3) {
  return select(skySystem.uniforms.aerialOn.greaterThan(0.5), aerialPerspective(p), vec4(0, 0, 0, 1))
}

/** 1 while there are Clouds in the scene and they're drawn: what reflects them (Water) reads it */
export const cloudsShown = uniform(0).setGroup(renderGroup)

/**
 * The clouds seen from `origin` along `dir` (world), as a mirror sees them: their light (rgb) and how much they cover
 * (a), from their sheet at mid-layer, lit and faded with distance as the layer is. Nothing while there are no Clouds.
 * For reflections (Water), which only need them roughly
 */
export function cloudReflection(origin: Vec3, dir: Vec3): Vec4 {
  return Fn(() => {
    const result = vec4(0).toVar()
    const t = field.flatHeight.sub(origin.y).div(max(dir.y, 1e-4)).toVar()
    If(cloudsShown.greaterThan(0.5).and(dir.y.greaterThan(0.01)).and(t.greaterThan(0)).and(t.lessThan(view.maxDistance)), () => {
      const p = origin.add(dir.mul(t))
      const d = density2D(p.xz).toVar()
      const cosLight = dot(dir, skySystem.uniforms.lightDirection)
      const phase = mix(hg(cosLight, 0.6), hg(cosLight, -0.25), 0.3).mul(4 * 3.14159)
      // From below: the thick middle of a cloud is its shaded underside
      const lit = sunColor().mul(LIGHT_GAIN).mul(exp(d.mul(-2.5))).mul(phase).mul(0.6).add(skyAmbient(0.6))
      const a = float(1).sub(exp(d.mul(-SIGMA * FLAT.thickness))).mul(exp(max(t.sub(config.fadeStart), 0).negate().div(config.fadeLength)))
      result.assign(vec4(lit, a))
    })
    return result
  })()
}

/**
 * The cloud layer's passes: the shadow map every SHADOW.interval frames, the march (or the flat sheet) at its resolution
 * and its blur, each frame before the composite reads them. The scene's depth is read after the scene pass has drawn it:
 * it's one of this node's properties, so the pass runs first
 */
class CloudPassNode extends ThreeNode {
  mode: CloudMode = 'volumetric'
  private frame = 0
  /** the wind's offset the shadow map was last drawn at (cloudShadowUniforms.drift) */
  readonly shadowWind = new Vector3()
  readonly shadowTarget = new RenderTarget(CLOUDS_DEFAULTS.shadowResolution, CLOUDS_DEFAULTS.shadowResolution, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
  })

  readonly cloudTarget = new RenderTarget(1, 1, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
  })

  /** the blur's horizontal half */
  private blurTarget = this.cloudTarget.clone()
  private shadowMaterial = shadowMapPass()
  private flatShadowMaterial = flatShadowPass()
  private marchMaterial
  private flatMaterial
  /** the blur's two halves: across, from the march into blurTarget, and down, back */
  private blurAcross
  private blurDown
  private blurStep = uniform(new Vector2())
  readonly texture: TextureNode
  private depthTexture: TextureNode
  private size = new Vector2()

  constructor(private scenePass: PassNode, private camera: PerspectiveCamera, private reversed: boolean) {
    super('vec4')
    this.updateBeforeType = NodeUpdateType.FRAME
    cloudShadowUniforms.map.value = this.shadowTarget.texture
    this.depthTexture = texture(scenePass.getTexture('depth'))
    this.texture = passTexture(this as unknown as PassNode, this.cloudTarget.texture)
    this.marchMaterial = quadMaterial(() => this.march())
    this.flatMaterial = quadMaterial(() => this.flat())
    this.blurAcross = quadMaterial(() => this.blurPass(texture(this.cloudTarget.texture), vec2(this.blurStep.x, 0)))
    this.blurDown = quadMaterial(() => this.blurPass(texture(this.blurTarget.texture), vec2(0, this.blurStep.y)))
  }

  // the scene's depth, read the same with or without reversed depth: reversed, it's 1 at the near plane and 0 at the far
  // one (the sky)
  private nearDepth() {
    return float(this.reversed
      ? 1
      : 0)
  }

  isSky(z: Float) {
    return this.reversed
      ? z.lessThanEqual(0)
      : z.greaterThanEqual(1)
  }

  private farther(a: Float, b: Float) {
    return this.reversed
      ? min(a, b)
      : max(a, b)
  }

  private viewPos(at: Vec2, z: Float) {
    return getViewPosition(at, z, view.projInv)
  }

  private viewRay() {
    return normalize(view.camWorld.mul(vec4(this.viewPos(uv(), this.nearDepth()), 0)).xyz)
  }

  /** farthest of the full-res pixels under this one: the composite trims what's in front of nearer ones */
  private sceneDistance() {
    const z = this.nearDepth().toVar()
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const)
      z.assign(this.farther(z, this.depthTexture.sample(uv().add(vec2(x - 0.5, y - 0.5).mul(view.depthTexel))).r))
    return select(this.isSky(z), view.maxDistance, length(this.viewPos(uv(), z)))
  }

  /** melts the layer into the horizon: full until fadeStart, gone at maxDistance */
  private fade(t: Float) {
    return exp(max(t.sub(config.fadeStart), 0).negate().div(config.fadeLength)).mul(step(t, view.maxDistance))
  }

  /**
   * The volumetric march, front to back through the clouds' slab in three stretches of the ray: the layer's own
   * (its base less its variation to its top and half its variation: LAYER_STEPS of them), and what's before and after
   * it, where only the game's cells (a cumulus towering over the layer, one under it) can be: OUTER_STEPS shared
   * between them by length. Marched as one, a tall cumulus stretched every step through the layer: its steps and its
   * dither showed (bands across the clouds, a grid in the haze). A stretch the ray doesn't cross costs nothing
   */
  private march() {
    const LAYER_STEPS = 36
    const OUTER_STEPS = 20
    const ro = view.camPos
    const rd = this.viewRay().toVar()
    const sceneDist = this.sceneDistance().toVar()
    const result = vec4(0).toVar()
    // ray / slab intersection
    const bottom = bounds.bottom
    const top = bounds.top
    If(abs(rd.y).greaterThanEqual(1e-4), () => {
      const tb = bottom.sub(ro.y).div(rd.y).toVar()
      const tt = top.sub(ro.y).div(rd.y).toVar()
      const t0 = max(min(tb, tt), 0).toVar()
      const t1 = min(max(tb, tt), min(sceneDist, view.maxDistance)).toVar()
      If(t1.greaterThan(t0), () => {
        // the layer's stretch of [t0, t1]
        const lb = field.base.sub(field.variation).sub(ro.y).div(rd.y)
        const lt = field.top.add(field.variation.mul(0.5)).sub(ro.y).div(rd.y)
        const la = clamp(min(lb, lt), t0, t1).toVar()
        const lz = clamp(max(lb, lt), t0, t1).toVar()
        const before = la.sub(t0).toVar()
        const after = t1.sub(lz).toVar()
        const outer = max(before.add(after), 1e-3)
        // the outer steps by length, at least one for a stretch there is
        const nBefore = select(before.greaterThan(0.5), max(floor(before.div(outer).mul(OUTER_STEPS).add(0.5)), 1), float(0)).toVar()
        const nAfter = select(after.greaterThan(0.5), max(float(OUTER_STEPS).sub(nBefore), 1), float(0)).toVar()
        const b = mod(floor(screenCoordinate.xy), 4)
        const jitter = array(BAYER.map(b => float(b))).element(int(b.y.mul(4).add(b.x))).toVar()
        const light = skySystem.uniforms.lightDirection
        const cosLight = dot(rd, light).toVar()
        const phase = mix(hg(cosLight, 0.6), hg(cosLight, -0.25), 0.3).mul(4 * 3.14159).toVar()
        const col = vec3(0).toVar()
        const T = float(1).toVar()
        const depth = vec2(0).toVar() // distance weighted by the light each step adds, and the weights
        const lightColor = sunColor().mul(LIGHT_GAIN).toVar()
        /** `n` steps from `from` to `to`, each at its jitter's share in, until the clouds hide what's behind */
        const stretch = (from: Float, to: Float, n: Float) => {
          If(n.greaterThan(0).and(T.greaterThanEqual(0.02)), () => {
            const dt = to.sub(from).div(n).toVar()
            const t = from.add(dt.mul(jitter)).toVar()
            Loop({
              start: int(0),
              end: int(n),
              type: 'int',
              condition: '<',
            }, () => {
              const p = ro.add(rd.mul(t)).toVar()
              const d = density(p).toVar()
              If(d.greaterThan(0.001), () => {
                const od = cloudOpticalDepth(p).toVar()
                If(od.lessThan(0), () => { // beyond the shadow map: a short march towards the light
                  od.assign(0)
                  for (let j = 1; j <= 4; j++)
                    od.addAssign(density(p.add(light.mul(j * j * 15))).mul((2 * j - 1) * 15))
                })
                const Ts = exp(od.mul(-SIGMA))
                const powder = float(1).sub(exp(d.mul(-2)))
                const h = clamp(p.y.sub(field.base).div(field.top.sub(field.base)), 0, 1)
                const lit = lightColor.mul(Ts).mul(phase).mul(mix(0.35, 1, powder)).add(skyAmbient(h.mul(h)))
                const a = float(1).sub(exp(d.mul(-SIGMA).mul(dt))).toVar()
                col.addAssign(T.mul(a).mul(lit))
                depth.addAssign(vec2(t, 1).mul(T).mul(a))
                T.mulAssign(float(1).sub(a))
                If(T.lessThan(0.02), () => {
                  Break()
                })
              })
              t.addAssign(dt)
            })
          })
        }
        stretch(t0, la, nBefore)
        stretch(la, lz, select(lz.sub(la).greaterThan(0.5), float(LAYER_STEPS), float(0)))
        stretch(lz, t1, nAfter)
        If(depth.y.greaterThan(0), () => {
          const air = haze(ro.add(rd.mul(depth.x.div(depth.y)))).toVar()
          col.assign(col.mul(air.a).add(air.rgb.mul(float(1).sub(T))))
        })
        result.assign(vec4(col, float(1).sub(T)).mul(this.fade(t0))) // premultiplied
      })
    })
    return result
  }

  private flat() {
    const rd = this.viewRay().toVar()
    const t = field.flatHeight.sub(view.camPos.y).div(rd.y).toVar()
    const result = vec4(0).toVar()
    If(abs(rd.y).greaterThanEqual(1e-4).and(t.greaterThan(0)).and(t.lessThanEqual(this.sceneDistance())), () => {
      const p = view.camPos.add(rd.mul(t)).toVar()
      const d = density2D(p.xz).toVar()
      If(d.greaterThan(0.001), () => {
        const cosLight = dot(rd, skySystem.uniforms.lightDirection).toVar()
        const phase = mix(hg(cosLight, 0.6), hg(cosLight, -0.25), 0.3).mul(4 * 3.14159)
        // seen from below, the thick middle of a cloud is its shaded underside
        const Ts = select(rd.y.greaterThan(0), exp(d.mul(-2.5)), float(1))
        const lit = sunColor().mul(LIGHT_GAIN).mul(Ts).mul(phase).mul(0.6).add(skyAmbient(select(rd.y.greaterThan(0), float(0), float(0.6)))).toVar()
        const a = float(1).sub(exp(d.mul(-SIGMA * FLAT.thickness))).toVar()
        const air = haze(p).toVar()
        lit.assign(lit.mul(air.a).add(air.rgb))
        result.assign(vec4(lit.mul(a), a).mul(this.fade(t))) // premultiplied
      })
    })
    return result
  }

  /**
   * One direction of the march's blur: 8 texels wide (9 taps, the end ones at half weight), its taps weighted down by
   * how far their scene distance is from this pixel's (the march stops there), so clouds in front of a ridge don't
   * bleed onto the sky beside it. Each of the Bayer pattern's 4 offsets a row gets the same weight (2), so at the
   * default blur (a tap a texel) the pattern averages out exactly; a Gaussian's unequal weights left a faint grid
   * where the march's steps are long
   */
  private blurPass(source: TextureNode, stepNode: Vec2) {
    const sceneLogDistance = (at: Vec2) => {
      const z = this.depthTexture.sample(at).r.toVar()
      return select(this.isSky(z), log(view.maxDistance), log(clamp(length(this.viewPos(at, z)), 1, view.maxDistance)))
    }
    const centre = sceneLogDistance(uv()).toVar()
    const sum = vec4(0).toVar()
    const weights = float(0).toVar()
    for (let i = -4; i <= 4; i++) {
      const at = uv().add(stepNode.mul(i)).toVar()
      const w = float(Math.abs(i) === 4
        ? 0.5
        : 1).mul(exp(abs(sceneLogDistance(at).sub(centre)).mul(-12))).toVar()
      sum.addAssign(source.sample(at).mul(w))
      weights.addAssign(w)
    }
    return sum.div(weights)
  }

  override setup(builder: NodeBuilder) {
    // built before this node: the scene pass draws before updateBefore reads its depth
    // NodeBuilder's own, missing from three's types
    ;(builder as unknown as { getNodeProperties(node: ThreeNode): Record<string, unknown> }).getNodeProperties(this).sceneDepth = this.scenePass.getTextureNode('depth')
    return this.texture
  }

  override updateBefore(frame: NodeFrame): undefined {
    const renderer = frame.renderer as Parameters<typeof drawQuad>[0]
    if (this.mode === 'off')
      return
    const cam = this.camera
    view.camPos.value.setFromMatrixPosition(cam.matrixWorld)
    view.projInv.value.copy(cam.projectionMatrixInverse)
    view.camWorld.value.copy(cam.matrixWorld)
    const depth = this.scenePass.getTexture('depth').image as { width: number, height: number }
    this.setSize(depth.width, depth.height)

    // the shadow map follows the camera, snapped to its texels so the shadows don't shimmer
    if (this.frame++ % SHADOW.interval === 0) {
      const texel = 2 * cloudShadowUniforms.extent.value / this.shadowTarget.width
      cloudShadowUniforms.origin.value.set(Math.round(view.camPos.value.x / texel) * texel, Math.round(view.camPos.value.z / texel) * texel)
      drawQuad(renderer, this.mode === 'flat'
        ? this.flatShadowMaterial
        : this.shadowMaterial, this.shadowTarget)
      // the wind's offset it was drawn at: frame() looks it up as far on as the clouds have moved since
      this.shadowWind.copy(field.windOffset.value)
    }

    drawQuad(renderer, this.mode === 'flat'
      ? this.flatMaterial
      : this.marchMaterial, this.cloudTarget)
    // the flat sheet is one read per pixel, without the march's offsets: nothing to blur
    if (this.mode === 'volumetric' && config.blur > 0) {
      const { width, height } = this.cloudTarget
      const stride = config.blur / 4 // the kernel's 4 taps each side
      this.blurStep.value.set(stride / width, stride / height)
      drawQuad(renderer, this.blurAcross, this.blurTarget)
      drawQuad(renderer, this.blurDown, this.cloudTarget)
    }
  }

  /** the march's size for a screen of width × height pixels */
  private setSize(width: number, height: number) {
    const scale = Math.min(config.resolution, Math.sqrt(config.maxPixels / Math.max(1, width * height)))
    const w = Math.max(1, Math.ceil(width * scale))
    const h = Math.max(1, Math.ceil(height * scale))
    view.depthTexel.value.set(1 / width, 1 / height)
    if (this.size.x === w && this.size.y === h)
      return
    this.size.set(w, h)
    this.cloudTarget.setSize(w, h)
    this.blurTarget.setSize(w, h)
  }

  /** redraw the shadow map on the next frame */
  redrawShadows() {
    this.frame = 0
  }

  /** the shadow map `resolution` texels a side, reaching `distance` (m) from the camera; redrawn if either changed */
  setShadowMap(distance: number, resolution: number) {
    if (cloudShadowUniforms.extent.value === distance && this.shadowTarget.width === resolution)
      return
    cloudShadowUniforms.extent.value = distance
    if (this.shadowTarget.width !== resolution)
      this.shadowTarget.setSize(resolution, resolution)
    this.redrawShadows()
  }

  override dispose() {
    for (const t of [this.shadowTarget, this.cloudTarget, this.blurTarget])
      t.dispose()
    for (const m of [
      this.shadowMaterial,
      this.flatShadowMaterial,
      this.marchMaterial,
      this.flatMaterial,
      this.blurAcross,
      this.blurDown,
    ])
      m.dispose()
    super.dispose()
  }
}

/**
 * A layer of cumulus clouds, raymarched as a post effect over the scene: lit by the sun (or the moon) through their own
 * depth, brighter on their tops, glowing towards the sun, drifting with the Wind, hazed by the Atmosphere, and shading what's
 * under them through the world's sun light. `flat` draws one sheet at mid-layer instead, much cheaper; `off` nothing.
 *
 *   - density: tileable 3D Worley FBM (made once) shaped by a height profile and a low-frequency coverage field,
 *     eroded by a finer octave; each cloud's base and top move by a further field, so the layer isn't one flat level
 *   - cost: marched at `resolution` of the screen (at most 1080p's pixels), stopped at the scene's depth, each pixel
 *     starting at a different offset (a 4x4 Bayer pattern) that a depth-aware blur averages out
 *   - shadows: a light-aligned optical-depth map around the camera, which the clouds light themselves from too
 */
export default class Clouds extends WithEditorHelper(GameObject) implements SkyPart {
  readonly props: CloudsProps
  private pass: CloudPassNode
  private removeEffect?: () => void
  /** The layer the shaders have, to see when skyState's changes (a graph, the server) */
  private appliedLayer = ''
  /** The cells' version the shaders have (skyState.cloudCellsVersion) */
  private appliedCells = -1

  /** Null when there are Clouds in the scene already */
  static create(position: Vector3, props?: Record<string, unknown>): Clouds | null {
    if (skySystem.get('clouds')) {
      Game.instance().logger?.warn('There are Clouds in the scene already')
      return null
    }
    return new Clouds(position, props)
  }

  private constructor(position: Vector3, props?: Record<string, unknown>) {
    super(undefined, position)
    this.props = readProps(CLOUDS_DEFAULTS, props)
    if (!['volumetric', 'flat', 'off'].includes(this.props.mode))
      this.props.mode = CLOUDS_DEFAULTS.mode
    if (!CLOUD_SHADOW_RESOLUTIONS.includes(this.props.shadowResolution))
      this.props.shadowResolution = CLOUDS_DEFAULTS.shadowResolution
    this.props.shadowDistance = Math.max(this.props.shadowDistance, 100)

    noiseNode.value = noiseTexture()
    const game = Game.instance()
    cloudRenderer = game.renderer.instance
    this.pass = new CloudPassNode(game.renderer.scenePass, game.camera.instance, game.renderer.instance.reversedDepthBuffer)
    skyState.useClouds(this.layerProps())
    skySystem.add('clouds', this)
    this.applyLayer()
    this.setShadows(this.props.shadows)
    this.registerEditorHelper(position, 'Clouds', {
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
    return { prefab: 'Clouds', props: this.props }
  }

  /** the composite over the scene: the clouds in front of each pixel, over it */
  private effect = (input: Node<'vec4'>) => {
    const pass = this.pass
    const game = Game.instance()
    const depth = texture(game.renderer.scenePass.getTexture('depth'))
    return Fn(() => {
      const scene = vec4(input).toVar()
      const c = pass.texture.sample(uv()).toVar()
      const z = depth.sample(uv()).r.toVar()
      If(pass.isSky(z).not().and(c.a.greaterThan(0)), () => {
        // keep only the part of the layer in front of this pixel (the march ran to the farthest depth)
        const v = getViewPosition(uv(), z, view.projInv).toVar()
        const rd = normalize(view.camWorld.mul(vec4(v, 0)).xyz).toVar()
        const dist = length(v)
        const t0 = float(0).toVar()
        const t1 = float(1e9).toVar()
        If(abs(rd.y).greaterThan(1e-4), () => {
          const s = cloudShadowUniforms.slab
          const tb = s.x.sub(view.camPos.y).div(rd.y).toVar()
          const tt = s.y.sub(view.camPos.y).div(rd.y).toVar()
          t0.assign(max(min(tb, tt), 0))
          t1.assign(max(tb, tt))
        })
        c.mulAssign(clamp(dist.sub(t0).div(max(t1.sub(t0), 1)), 0, 1))
      })
      return vec4(scene.rgb.mul(float(1).sub(c.a)).add(c.rgb), scene.a)
    })() as Node<'vec4'>
  }

  /** The layer as the scene has it */
  private layerProps(): CloudLayer {
    const { mode, base, top, coverage, variation } = this.props
    return { mode, base, top, coverage, variation }
  }

  /** The layer now: skyState's, which a graph or the server may have changed since the scene set it */
  get layer(): CloudLayer {
    return skyState.clouds ?? this.layerProps()
  }

  /** The layer's settings into its shaders, the shadow map redrawn and the effect in or out by the mode */
  private applyLayer() {
    const p = {
      ...this.props,
      ...this.layer,
    }
    this.appliedLayer = JSON.stringify(this.layer)
    Object.assign(config, p)
    field.base.value = p.base
    this.pass.setShadowMap(p.shadowDistance, p.shadowResolution)
    field.top.value = Math.max(p.top, p.base + 1)
    field.variation.value = p.variation
    field.coverage.value = p.coverage
    field.flatHeight.value = FLAT.height()
    view.maxDistance.value = p.maxDistance
    this.pass.mode = p.mode
    this.pass.redrawShadows()
    this.applySlab()
    cloudsShown.value = p.mode === 'off'
      ? 0
      : 1
    cloudShadowUniforms.strength.value = p.shadows && p.mode !== 'off'
      ? 1
      : 0
    const renderer = Game.instance().renderer
    if (p.mode === 'off') {
      this.removeEffect?.()
      this.removeEffect = undefined
    }
    else if (!this.removeEffect) {
      this.removeEffect = renderer.addEffect('clouds', this.effect)
    }
  }

  /** The clouds' shadow into the world's sun light's, or out of it */
  private setShadows(on: boolean) {
    skySystem.sunShadow.setFactor(on ? cloudSunlight : undefined, skySystem.sunLight)
    cloudShadowUniforms.strength.value = on && this.layer.mode !== 'off'
      ? 1
      : 0
  }

  /** the slab the clouds can be in (the layer's and its cells'): the march's, the shadow map's, and the one the composite trims against and receivers look shadows up in; 'off' puts it out of reach */
  private applySlab(): void {
    const { bottom, top } = slab()
    bounds.bottom.value = bottom
    bounds.top.value = top
    const flat = FLAT.height()
    const [from, to] = config.mode === 'volumetric'
      ? [bottom, top]
      : config.mode === 'flat'
        ? [flat, flat + 1]
        : [-1e5, -1e5 + 1]
    cloudShadowUniforms.slab.value.set(from, to)
  }

  frame(_delta: number, _camera: Camera): void {
    // skyState moves them: the time they change shape over, how far the wind has carried them
    field.time.value = skyState.cloudTime
    field.windOffset.value.copy(skyState.windOffset)
    cloudShadowUniforms.drift.value.set(skyState.windOffset.x - this.pass.shadowWind.x, skyState.windOffset.z - this.pass.shadowWind.z)
    if (JSON.stringify(this.layer) !== this.appliedLayer)
      this.applyLayer()
    if (skyState.cloudCellsVersion !== this.appliedCells) {
      this.appliedCells = skyState.cloudCellsVersion
      uploadCells()
      this.applySlab()
      this.pass.redrawShadows()
    }

    const dir = skySystem.lightDirection
    const lightDir = cloudShadowUniforms.lightDir.value.copy(dir)
    if (lightDir.y < MIN_LIGHT_Y) {
      lightDir.y = 0
      lightDir.setLength(Math.sqrt(1 - MIN_LIGHT_Y * MIN_LIGHT_Y))
      if (lightDir.lengthSq() < 1e-6)
        lightDir.set(0, 0, 1)
      lightDir.y = MIN_LIGHT_Y
      lightDir.normalize()
    }
    // the sky's light: as bright as the sky (the sun's height, the Sky's brightness), warmer at dusk, faint at night
    const day = skySystem.daylight
    const moonlit = 0.03 * (1 - Math.cos(2 * Math.PI * skySystem.moonAge)) / 2
    const strength = skySystem.skyLuminance * skySystem.sunIntensity * Math.max(day * day, moonlit)
    // warm in the dusk's band of daylight, moonlit blue below it, white above
    const dusk = Math.min(day / 0.15, 1) * (1 - Math.min(day / 0.6, 1))
    const night = 1 - Math.min(day / 0.15, 1)
    view.skyLight.value.setRGB(1 - 0.3 * night, 1 - 0.22 * dusk - 0.2 * night, 1 - 0.35 * dusk).multiplyScalar(strength)

    // An HDRI as the scene's environment: its sky lights the clouds, so they take its colours (a sunset's, an overcast
    // day's). Not the Sky's own capture of itself, which the clouds' own light already follows
    const scene = Game.instance().scene
    const map = scene.environment
    const sky = map && !skySystem.skyLightsScene
      ? findSky(map)
      : undefined
    view.fromEnvironment.value = sky
      ? 1
      : 0
    if (sky) {
      view.environmentAbove.value.copy(sky.above).multiplyScalar(scene.environmentIntensity)
      view.environmentHorizon.value.copy(sky.horizon).multiplyScalar(scene.environmentIntensity)
    }
  }

  /** The cloud layer's density at `p` (0..1), as the GPU reads it: e.g. to fog the view or wet a lens inside a cloud */
  densityAt(p: Vector3): number {
    return cloudDensityAt(p, this.layer, skyState.windOffset, skyState.cloudTime, skyState.cloudCells)
  }

  /** How much light gets through the clouds from `origin` along `dir` (0..1), e.g. towards the sun for a lens flare */
  transmittance(origin: Vector3, dir: Vector3, steps = 24): number {
    return cloudTransmittance(origin, dir, this.layer, skyState.windOffset, skyState.cloudTime, this.props.maxDistance, steps, skyState.cloudCells)
  }

  private properties(): PropertyField[] {
    const p = this.props
    // The layer's: saved with the scene, and the running layer changed with them
    const layer = (key: 'base' | 'top' | 'coverage' | 'variation') => (v: number) => {
      p[key] = v
      skyState.setClouds({ [key]: v })
      this.applyLayer()
    }
    const set = (key: 'resolution' | 'maxDistance' | 'shadowDistance') => (v: number) => {
      p[key] = v
      this.applyLayer()
    }
    return [
      {
        type: 'select',
        label: 'mode',
        options: () => [
          { value: 'volumetric', label: 'Volumetric' },
          { value: 'flat', label: 'Flat (cheap)' },
          { value: 'off', label: 'Off' },
        ],
        getValue: () => p.mode,
        setValue: (v) => {
          p.mode = v as CloudMode
          skyState.setClouds({ mode: p.mode })
          this.applyLayer()
        },
      },
      slider('base (m)', 0, 5000, 10, () => p.base, layer('base')),
      slider('top (m)', 10, 8000, 10, () => p.top, layer('top')),
      slider('coverage', 0, 1, 0.01, () => p.coverage, layer('coverage')),
      slider('variation (m)', 0, 1000, 5, () => p.variation, layer('variation')),
      slider('resolution', 0.25, 1, 0.05, () => p.resolution, set('resolution')),
      slider('max distance (m)', 1000, 40000, 100, () => p.maxDistance, set('maxDistance')),
      slider('shadow distance (m)', 1000, 30000, 500, () => p.shadowDistance, set('shadowDistance')),
      {
        type: 'select',
        label: 'shadow resolution',
        options: () => CLOUD_SHADOW_RESOLUTIONS.map(r => ({
          value: String(r),
          label: `${r} (${Math.round(2 * p.shadowDistance / r)} m)`,
        })),
        getValue: () => String(p.shadowResolution),
        setValue: (v) => {
          p.shadowResolution = Number(v)
          this.applyLayer()
        },
      },
      {
        type: 'checkbox',
        label: 'shadows',
        getValue: () => p.shadows,
        setValue: (v) => {
          p.shadows = v
          this.setShadows(v)
        },
      },
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    this.setShadows(false)
    this.removeEffect?.()
    this.removeEffect = undefined
    skyState.useClouds(undefined)
    skySystem.remove('clouds', this)
    cloudsShown.value = 0
    this.pass.dispose()
    super.destroy()
  }
}
