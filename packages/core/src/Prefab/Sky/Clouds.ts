import type { Camera, DirectionalLight, Node, NodeBuilder, NodeFrame, PassNode, PerspectiveCamera, TextureNode } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SkyPart } from './skySystem'
import * as tsl from 'three/tsl'
import { Color, Data3DTexture, HalfFloatType, LinearFilter, Matrix4, NodeUpdateType, RedFormat, RenderTarget, RepeatWrapping, ShadowNode, Texture, Node as ThreeNode, Vector2, Vector3 } from 'three/webgpu'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import GameObject from '../../World/GameObject'
import { aerialPerspective } from './air'
import { readProps, slider } from './props'
import { drawQuad, quadMaterial } from './quad'
import { skySystem } from './skySystem'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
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
  positionWorld,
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
} = tsl as any
type N = any

/** volumetric: raymarched 3D clouds; flat: one textured sheet (much cheaper); off: none, and no shadows */
export type CloudMode = 'volumetric' | 'flat' | 'off'

export interface CloudsProps {
  mode: CloudMode
  /** The layer's base and top (m) */
  base: number
  top: number
  /** How much of the sky they cover, 0 to 1 */
  coverage: number
  /** How far each cloud's base moves up or down (m), its top by half, so the layer isn't one flat level */
  variation: number
  /** Their shadows on what's under them (the world's sun light must cast shadows) */
  shadows: boolean
  /** The share of the screen's resolution the clouds are marched at */
  resolution: number
  /** How far out they're drawn (m) */
  maxDistance: number
}

export const CLOUDS_DEFAULTS: CloudsProps = {
  mode: 'volumetric',
  base: 600,
  top: 900,
  coverage: 0.45,
  variation: 150,
  shadows: true,
  resolution: 1,
  maxDistance: 15000,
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
/** extinction per metre at density 1 */
const SIGMA = 0.02
const NOISE_SIZE = 64
/** texels, half-width (m), frames between updates */
const SHADOW = { size: 512, extent: 3000, interval: 4 }
/** where the layer's clouds can be, variation included */
const slab = () => ({ bottom: config.base - config.variation, top: config.top + config.variation * 0.5 })
/** flat mode: a single sheet at mid-layer, treated as this thick (m) for opacity and shadows */
const FLAT = {
  height: () => (config.base + config.top) / 2,
  thickness: 150,
}
/** the light's direction for the shadow map: never lower than this, so the map stays finite at dusk */
const MIN_LIGHT_Y = 0.08

/** tileable 3D Worley noise, 3 octaves, inverted (1 = inside a blob) */
function worleyTexture(size: number) {
  const data = new Uint8Array(size ** 3)
  const octave = (cells: number, seed: number) => {
    let s = seed
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647)
    const pts = new Float32Array(cells ** 3 * 3)
    for (let i = 0; i < pts.length; i++)
      pts[i] = rnd()
    const out = new Float32Array(size ** 3)
    const cs = size / cells
    for (let z = 0; z < size; z++) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const cx = Math.floor(x / cs)
          const cy = Math.floor(y / cs)
          const cz = Math.floor(z / cs)
          let best = 9
          for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const nx = cx + dx
                const ny = cy + dy
                const nz = cz + dz
                const k = ((((nz + cells) % cells) * cells + ((ny + cells) % cells)) * cells + ((nx + cells) % cells)) * 3
                const px = (nx + pts[k]!) * cs - x
                const py = (ny + pts[k + 1]!) * cs - y
                const pz = (nz + pts[k + 2]!) * cs - z
                best = Math.min(best, (px * px + py * py + pz * pz) / (cs * cs))
              }
            }
          }
          out[(z * size + y) * size + x] = 1 - Math.min(1, Math.sqrt(best))
        }
      }
    }
    return out
  }
  const o1 = octave(4, 7)
  const o2 = octave(8, 13)
  const o3 = octave(16, 29)
  for (let i = 0; i < data.length; i++)
    data[i] = Math.round(255 * (o1[i]! * 0.625 + o2[i]! * 0.25 + o3[i]! * 0.125))
  const tex = new Data3DTexture(data, size, size, size)
  tex.format = RedFormat
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.wrapR = RepeatWrapping
  tex.unpackAlignment = 1
  tex.needsUpdate = true
  return tex
}

/** made with the first Clouds (it takes a moment) and kept */
let noise: Data3DTexture | undefined
const noiseNode = texture3D(new Data3DTexture(new Uint8Array(1), 1, 1, 1)) as TextureNode
/** the noise at p (in repeats), unfiltered across mips (it has none): also inside loops and branches */
const sampleNoise = (p: N) => noiseNode.sample(p).level(float(0)).r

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

const remap = (v: N, a: N | number, b: N | number, c: number, d: number) => float(c).add(v.sub(a).div(float(b).sub(a)).mul(d - c))

/** the clouds' density at p (0..1) */
const density = Fn(([p]: [N]) => {
  const result = float(0).toVar()
  const q = p.add(field.windOffset).toVar()
  // per-cloud height (a field at about one cloud's size): bases move by up to `variation`, tops by half
  const shift = clamp(sampleNoise(vec3(q.xz.div(2000), 0.71)).sub(0.5).mul(4), -1, 1).mul(field.variation).toVar()
  const h = clamp(p.y.sub(field.base).sub(shift).div(field.top.sub(field.base).sub(shift.mul(0.5))), 0, 1).toVar()
  const profile = smoothstep(0, 0.12, h).mul(float(1).sub(smoothstep(0.45, 1, h))).toVar() // flat-ish bases, rounded tops
  If(profile.greaterThan(0), () => {
    const coverage = sampleNoise(vec3(q.xz.div(16000), 0.37))
    const shape = sampleNoise(q.div(1800).add(vec3(0, field.time.mul(0.00002), 0)))
    const c = clamp(remap(coverage, 0.25, 0.75, 0, 1), 0, 1).mul(field.coverage).mul(1.6).toVar()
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
const density2D = Fn(([xz]: [N]) => {
  const result = float(0).toVar()
  const q = vec3(xz.x, field.flatHeight, xz.y).add(field.windOffset).toVar()
  const coverage = sampleNoise(vec3(q.xz.div(16000), 0.37))
  const shape = sampleNoise(q.div(1800))
  const c = clamp(remap(coverage, 0.25, 0.75, 0, 1), 0, 1).mul(field.coverage).mul(1.6).toVar()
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
  extent: uniform(SHADOW.extent).setGroup(renderGroup),
  slab: uniform(new Vector2(slab().bottom, slab().top)).setGroup(renderGroup),
  /** towards the light, never lower than MIN_LIGHT_Y */
  lightDir: uniform(new Vector3(0, 1, 0)).setGroup(renderGroup),
  /** 1: the clouds shade what's under them, 0: not */
  strength: uniform(0).setGroup(renderGroup),
}

/**
 * Optical depth from the top of the layer down to a point, looked up in the shadow map. Each texel is a ray of light,
 * indexed where it crosses the layer's bottom; RGBA hold the depth at 1/4..4/4 of the way down. -1 outside the map.
 */
const cloudOpticalDepth = Fn(([p]: [N]) => {
  const { map, origin, extent, slab: s, lightDir } = cloudShadowUniforms
  const result = float(0).toVar()
  If(p.y.lessThan(s.y), () => {
    const q = p.xz.sub(lightDir.xz.mul(p.y.sub(s.x)).div(lightDir.y))
    const at = q.sub(origin).div(extent.mul(2)).add(0.5).toVar()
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
 * light by it while the Clouds are in (CloudShadowNode); a material lit some other way can use it too. 1 in any renderer
 * but the game's: the shadow map is the game renderer's render target
 */
export function cloudSunlight(world: N): Node {
  return Fn((builder: { renderer: unknown }) => builder.renderer === cloudRenderer
    ? exp(max(cloudOpticalDepth(world), 0).mul(-SIGMA).mul(cloudShadowUniforms.strength))
    : float(1))()
}

/** The world's sun light's shadow, times the clouds' */
class CloudShadowNode extends ShadowNode {
  setup(builder: NodeBuilder) {
    return (super.setup(builder) as N).mul(cloudSunlight(positionWorld))
  }
}

function shadowMapPass() {
  return quadMaterial(() => {
    const bottom = field.base.sub(field.variation)
    const top = field.top.add(field.variation.mul(0.5))
    const xz = cloudShadowUniforms.origin.add(uv().sub(0.5).mul(2).mul(cloudShadowUniforms.extent))
    const q = vec3(xz.x, bottom, xz.y).toVar()
    const light = cloudShadowUniforms.lightDir
    const len = top.sub(bottom).div(light.y).toVar()
    const ds = len.div(16).toVar()
    const od = float(0).toVar()
    const out = vec4(0).toVar()
    Loop(16, ({ i }: { i: N }) => {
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

/** The direct light's colour (HDR) at intensity 1, for a cloud's sunlit side: matched to a clear day's sky under ACES */
const LIGHT_GAIN = vec3(1.33, 1.26, 1.17)
const AMBIENT_LOW = vec3(1.25, 1.45, 1.75).div(4.2)
const AMBIENT_HIGH = vec3(2.6, 2.8, 3.1).div(4.2)
const hg = (c: N, g: number) => float(1 - g * g).div(pow(float(1 + g * g).sub(c.mul(2 * g)), 1.5).mul(4 * 3.14159))

/** the screen passes' view: the game camera's (the pipeline's own quad has a camera of its own) */
const view = {
  camPos: uniform(new Vector3()),
  projInv: uniform(new Matrix4()),
  camWorld: uniform(new Matrix4()),
  maxDistance: uniform(config.maxDistance),
  depthTexel: uniform(new Vector2()),
  /** the sky's light on the clouds: its brightness and colour now */
  skyLight: uniform(new Color(1, 1, 1)),
}

/** the haze between the camera and `p`, when the Atmosphere draws it; none without */
function haze(p: N) {
  return select(skySystem.uniforms.aerialOn.greaterThan(0.5), aerialPerspective(p), vec4(0, 0, 0, 1))
}

/**
 * The cloud layer's passes: the shadow map every SHADOW.interval frames, the march (or the flat sheet) at its resolution
 * and its blur, each frame before the composite reads them. The scene's depth is read after the scene pass has drawn it:
 * it's one of this node's properties, so the pass runs first
 */
class CloudPassNode extends ThreeNode {
  mode: CloudMode = 'volumetric'
  private frame = 0
  readonly shadowTarget = new RenderTarget(SHADOW.size, SHADOW.size, {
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
  private depth: TextureNode
  private size = new Vector2()

  constructor(private scenePass: PassNode, private camera: PerspectiveCamera, private reversed: boolean) {
    super('vec4')
    this.updateBeforeType = NodeUpdateType.FRAME
    cloudShadowUniforms.map.value = this.shadowTarget.texture
    this.depth = texture(scenePass.getTexture('depth'))
    this.texture = passTexture(this as unknown as PassNode, this.cloudTarget.texture)
    this.marchMaterial = quadMaterial(() => this.march())
    this.flatMaterial = quadMaterial(() => this.flat())
    this.blurAcross = quadMaterial(() => this.blur(texture(this.cloudTarget.texture), vec2(this.blurStep.x, 0)))
    this.blurDown = quadMaterial(() => this.blur(texture(this.blurTarget.texture), vec2(0, this.blurStep.y)))
  }

  // the scene's depth, read the same with or without reversed depth: reversed, it's 1 at the near plane and 0 at the far
  // one (the sky)
  private nearDepth() {
    return float(this.reversed
      ? 1
      : 0)
  }

  isSky(z: N) {
    return this.reversed
      ? z.lessThanEqual(0)
      : z.greaterThanEqual(1)
  }

  private farther(a: N, b: N) {
    return this.reversed
      ? min(a, b)
      : max(a, b)
  }

  private viewPos(at: N, z: N) {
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
      z.assign(this.farther(z, this.depth.sample(uv().add(vec2(x - 0.5, y - 0.5).mul(view.depthTexel))).r))
    return select(this.isSky(z), view.maxDistance, length(this.viewPos(uv(), z)))
  }

  /** melts the layer into the horizon: full until fadeStart, gone at maxDistance */
  private fade(t: N) {
    return exp(max(t.sub(config.fadeStart), 0).negate().div(config.fadeLength)).mul(step(t, view.maxDistance))
  }

  private march() {
    const STEPS = 48
    const ro = view.camPos
    const rd = this.viewRay().toVar()
    const sceneDist = this.sceneDistance().toVar()
    const result = vec4(0).toVar()
    // ray / slab intersection
    const bottom = field.base.sub(field.variation)
    const top = field.top.add(field.variation.mul(0.5))
    If(abs(rd.y).greaterThanEqual(1e-4), () => {
      const tb = bottom.sub(ro.y).div(rd.y).toVar()
      const tt = top.sub(ro.y).div(rd.y).toVar()
      const t0 = max(min(tb, tt), 0).toVar()
      const t1 = min(max(tb, tt), min(sceneDist, view.maxDistance)).toVar()
      If(t1.greaterThan(t0), () => {
        const dt = t1.sub(t0).div(STEPS).toVar()
        const b = mod(floor(screenCoordinate.xy), 4)
        const jitter = array(BAYER.map(b => float(b))).element(int(b.y.mul(4).add(b.x)))
        const t = t0.add(dt.mul(jitter)).toVar()
        const light = skySystem.uniforms.lightDirection
        const cosLight = dot(rd, light).toVar()
        const phase = mix(hg(cosLight, 0.6), hg(cosLight, -0.25), 0.3).mul(4 * 3.14159).toVar()
        const col = vec3(0).toVar()
        const T = float(1).toVar()
        const depth = vec2(0).toVar() // distance weighted by the light each step adds, and the weights
        const lightColor = skySystem.uniforms.lightColor.mul(LIGHT_GAIN).toVar()
        Loop(STEPS, () => {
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
            const lit = lightColor.mul(Ts).mul(phase).mul(mix(0.35, 1, powder)).add(mix(AMBIENT_LOW.mul(0.55), AMBIENT_HIGH, h.mul(h)).mul(view.skyLight).mul(0.5))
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
        const lit = skySystem.uniforms.lightColor.mul(LIGHT_GAIN).mul(Ts).mul(phase).mul(0.6).add(mix(AMBIENT_LOW.mul(0.55), AMBIENT_HIGH, select(rd.y.greaterThan(0), float(0), float(0.6))).mul(view.skyLight).mul(0.5)).toVar()
        const a = float(1).sub(exp(d.mul(-SIGMA * FLAT.thickness))).toVar()
        const air = haze(p).toVar()
        lit.assign(lit.mul(air.a).add(air.rgb))
        result.assign(vec4(lit.mul(a), a).mul(this.fade(t))) // premultiplied
      })
    })
    return result
  }

  /**
   * One direction of the march's blur: a Gaussian whose taps are weighted down by how far their scene distance is from
   * this pixel's (the march stops there), so clouds in front of a ridge don't bleed onto the sky beside it
   */
  private blur(source: TextureNode, stepNode: N) {
    const sceneLogDistance = (at: N) => {
      const z = this.depth.sample(at).r.toVar()
      return select(this.isSky(z), log(view.maxDistance), log(clamp(length(this.viewPos(at, z)), 1, view.maxDistance)))
    }
    const centre = sceneLogDistance(uv()).toVar()
    const sum = vec4(0).toVar()
    const weights = float(0).toVar()
    for (let i = -4; i <= 4; i++) {
      const at = uv().add(stepNode.mul(i)).toVar()
      const w = float(Math.exp(-(i * i) / 18)).mul(exp(abs(sceneLogDistance(at).sub(centre)).mul(-12))).toVar()
      sum.addAssign(source.sample(at).mul(w))
      weights.addAssign(w)
    }
    return sum.div(weights)
  }

  setup(builder: NodeBuilder) {
    // built before this node: the scene pass draws before updateBefore reads its depth
    (builder as N).getNodeProperties(this).sceneDepth = this.scenePass.getTextureNode('depth')
    return this.texture
  }

  updateBefore(frame: NodeFrame): undefined {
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
      const texel = 2 * SHADOW.extent / SHADOW.size
      cloudShadowUniforms.origin.value.set(Math.round(view.camPos.value.x / texel) * texel, Math.round(view.camPos.value.z / texel) * texel)
      drawQuad(renderer, this.mode === 'flat'
        ? this.flatShadowMaterial
        : this.shadowMaterial, this.shadowTarget)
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

  dispose() {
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
  private shadowNode?: CloudShadowNode
  private shadowLight?: DirectionalLight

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

    noise ??= worleyTexture(NOISE_SIZE)
    noiseNode.value = noise
    const game = Game.instance()
    cloudRenderer = game.renderer.instance
    this.pass = new CloudPassNode(game.renderer.scenePass, game.camera.instance, game.renderer.instance.reversedDepthBuffer)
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

  /** The layer's settings into its shaders, the shadow map redrawn and the effect in or out by the mode */
  private applyLayer() {
    const p = this.props
    Object.assign(config, p)
    field.base.value = p.base
    field.top.value = Math.max(p.top, p.base + 1)
    field.variation.value = p.variation
    field.coverage.value = p.coverage
    field.flatHeight.value = FLAT.height()
    view.maxDistance.value = p.maxDistance
    this.pass.mode = p.mode
    this.pass.redrawShadows()
    // the slab the composite trims against and receivers look shadows up in; 'off' puts it out of reach
    const { bottom, top } = slab()
    const flat = FLAT.height()
    const [from, to] = p.mode === 'volumetric'
      ? [bottom, top]
      : p.mode === 'flat'
        ? [flat, flat + 1]
        : [-1e5, -1e5 + 1]
    cloudShadowUniforms.slab.value.set(from, to)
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
    const light = skySystem.sunLight
    if (on && light && !this.shadowNode) {
      this.shadowNode = new CloudShadowNode(light, light.shadow)
      this.shadowLight = light
      light.shadow.shadowNode = this.shadowNode as unknown as Node
      skySystem.rebuildSunShadow()
    }
    else if (!on && this.shadowNode) {
      const shadow = this.shadowLight!.shadow as { shadowNode?: unknown }
      if (shadow.shadowNode === this.shadowNode)
        delete shadow.shadowNode
      this.shadowNode = undefined
      this.shadowLight = undefined
      skySystem.rebuildSunShadow()
    }
    cloudShadowUniforms.strength.value = on && this.props.mode !== 'off'
      ? 1
      : 0
  }

  frame(delta: number, _camera: Camera): void {
    field.time.value += delta
    // the noise moves against the sample position, so the clouds travel WITH the wind
    field.windOffset.value.addScaledVector(skySystem.windVelocity, -delta)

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
  }

  /** The cloud layer's density at `p` (0..1), as the GPU reads it: e.g. to fog the view or wet a lens inside a cloud */
  densityAt(p: Vector3): number {
    if (this.props.mode === 'off' || !noise)
      return 0
    const data = noise.image.data as Uint8Array
    const n = NOISE_SIZE
    const at = (x: number, y: number, z: number) => data[(((z % n + n) % n) * n + ((y % n + n) % n)) * n + ((x % n + n) % n)]!
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t
    const sample = (sx: number, sy: number, sz: number) => {
      const fx = sx * n - 0.5
      const fy = sy * n - 0.5
      const fz = sz * n - 0.5
      const x = Math.floor(fx)
      const y = Math.floor(fy)
      const z = Math.floor(fz)
      const tx = fx - x
      const ty = fy - y
      const tz = fz - z
      const plane = (k: number) => lerp(lerp(at(x, y, k), at(x + 1, y, k), tx), lerp(at(x, y + 1, k), at(x + 1, y + 1, k), tx), ty)
      return lerp(plane(z), plane(z + 1), tz) / 255
    }
    const clampN = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
    const smooth = (a: number, b: number, v: number) => {
      const t = clampN((v - a) / (b - a), 0, 1)
      return t * t * (3 - 2 * t)
    }
    const remapN = (v: number, a: number, b: number, c: number, d: number) => c + (v - a) / (b - a) * (d - c)
    const w = field.windOffset.value
    const t = field.time.value
    const qx = p.x + w.x
    const qz = p.z + w.z
    const coverage = clampN(remapN(sample(qx / 16000, qz / 16000, 0.37), 0.25, 0.75, 0, 1), 0, 1) * field.coverage.value * 1.6
    if (coverage <= 0)
      return 0
    const detailAt = (qy: number) => sample(qx / 380 + t * 0.00005, qy / 380 + t * 0.00005, qz / 380 + t * 0.00005)
    if (this.props.mode === 'flat') {
      if (Math.abs(p.y - field.flatHeight.value) > FLAT.thickness / 2)
        return 0
      const qy = field.flatHeight.value + w.y
      const d = remapN(sample(qx / 1800, qy / 1800, qz / 1800), 1 - coverage, 1, 0, 1)
      if (d <= 0)
        return 0
      return clampN((d - (1 - detailAt(qy)) * 0.22) * 3, 0, 1)
    }
    const qy = p.y + w.y
    const shift = clampN((sample(qx / 2000, qz / 2000, 0.71) - 0.5) * 4, -1, 1) * field.variation.value
    const h = clampN((p.y - field.base.value - shift) / (field.top.value - field.base.value - shift * 0.5), 0, 1)
    const profile = smooth(0, 0.12, h) * (1 - smooth(0.45, 1, h))
    if (profile <= 0)
      return 0
    const shape = sample(qx / 1800, qy / 1800 + t * 0.00002, qz / 1800)
    let d = remapN(shape * profile, 1 - coverage, 1, 0, 1)
    if (d <= 0)
      return 0
    d -= (1 - detailAt(qy)) * 0.22 * (1 - h * 0.5)
    return clampN(d * 3, 0, 1)
  }

  /** How much light gets through the clouds from `origin` along `dir` (0..1), e.g. towards the sun for a lens flare */
  transmittance(origin: Vector3, dir: Vector3, steps = 24): number {
    if (this.props.mode === 'off' || Math.abs(dir.y) < 1e-3)
      return 1
    const { bottom, top } = slab()
    const t0 = Math.max(Math.min((bottom - origin.y) / dir.y, (top - origin.y) / dir.y), 0)
    const t1 = Math.min(Math.max((bottom - origin.y) / dir.y, (top - origin.y) / dir.y), this.props.maxDistance)
    if (t1 <= t0)
      return 1
    const dt = (t1 - t0) / steps
    const p = new Vector3()
    let depth = 0
    for (let i = 0; i < steps; i++)
      depth += this.densityAt(p.copy(origin).addScaledVector(dir, t0 + (i + 0.5) * dt)) * dt
    return Math.exp(-depth * SIGMA)
  }

  private properties(): PropertyField[] {
    const p = this.props
    const set = (key: 'base' | 'top' | 'coverage' | 'variation' | 'resolution' | 'maxDistance') => (v: number) => {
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
          this.applyLayer()
        },
      },
      slider('base (m)', 0, 5000, 10, () => p.base, set('base')),
      slider('top (m)', 10, 8000, 10, () => p.top, set('top')),
      slider('coverage', 0, 1, 0.01, () => p.coverage, set('coverage')),
      slider('variation (m)', 0, 1000, 5, () => p.variation, set('variation')),
      slider('resolution', 0.25, 1, 0.05, () => p.resolution, set('resolution')),
      slider('max distance (m)', 1000, 40000, 100, () => p.maxDistance, set('maxDistance')),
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

  destroy(): void {
    this.setShadows(false)
    this.removeEffect?.()
    this.removeEffect = undefined
    skySystem.remove('clouds', this)
    this.pass.dispose()
    super.destroy()
  }
}
