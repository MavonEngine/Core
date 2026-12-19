import type { NodeBuilder } from 'three/webgpu'
import type { PushPoints } from '../../Shaders/Nodes/pushPoints'
import * as tsl from 'three/tsl'
import { BufferAttribute, BufferGeometry, DoubleSide, MeshStandardNodeMaterial, PhysicalLightingModel, Vector2, Vector4 } from 'three/webgpu'
import { windFieldTexture } from '../Sky/windFieldNode'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const {
  abs,
  attribute,
  cameraPosition,
  clamp,
  cos,
  cross,
  diffuseColor,
  dot,
  float,
  Fn,
  int,
  length,
  max,
  min,
  mix,
  normalize,
  normalView,
  positionViewDirection,
  positionWorld,
  pow,
  select,
  sin,
  smoothstep,
  transformNormalToView,
  uniform,
  uniformArray,
  uv,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} = tsl as any
type N = any

/** The most grass types a layer's material has room for (MAX_GRASS_TYPES) */
const TYPE_SLOTS = 8

/** What every blade of a layer reads, updated in place each frame */
export function createGrassUniforms() {
  const slots = () => Array.from({ length: TYPE_SLOTS }, () => new Vector4())
  return {
    time: uniform(0),
    /**
     * How much of the wind the grass feels now, 0 – 1: it eases into a Wind coming or going rather than snapping (see
     * Grass). The wind itself, place by place, is the wind field's (windFieldTexture)
     */
    windShare: uniform(0),
    maxDistance: uniform(70),
    /**
     * Each grass type's look, by its index (a blade's `bladeClump` w). Linear colours: the base colour and its colour
     * variation; the tip colour and its roughness; its wind response, sway and translucency
     */
    typeBase: uniformArray(slots(), 'vec4'),
    typeTip: uniformArray(slots(), 'vec4'),
    typeMotion: uniformArray(slots(), 'vec4'),
    /**
     * The waves running through the grass: the way they go (x, z), and how far they've gone (m, within a wave). Moved on
     * by Grass each frame as far as the wind blew, so a gust speeds them up smoothly rather than jumping them along
     */
    waveDirection: uniform(new Vector2(1, 0)),
    wavePhase: uniform(0),
  }
}

export type GrassUniforms = ReturnType<typeof createGrassUniforms>

/** How far a blade's normal turns out towards its edges, so a flat blade is lit as if it were rounded */
const ROUNDING = 0.7
/** How much wider an edge-on blade is drawn, of its width: thin blades seen side on would vanish into lines */
const THICKENING = 0.7
/** The wind's waves through the grass: metres a wave, and their swing against the wind's bend */
export const WAVE_LENGTH = 7
const WAVE_SWING = 0.3

/**
 * A blade: a strip `segments` high, narrowing to a point, across x (-0.5 – 0.5) and up y (0 – 1). The shader sizes,
 * turns and bends it per blade
 */
export function bladeGeometry(segments: number): BufferGeometry {
  const positions: number[] = []
  const uvs: number[] = []
  const index: number[] = []
  for (let i = 0; i < segments; i++) {
    const t = i / segments
    const w = 0.5 * (1 - t) ** 0.7
    positions.push(-w, t, 0, w, t, 0)
    uvs.push(0, t, 1, t)
  }
  positions.push(0, 1, 0)
  uvs.push(0.5, 1)
  for (let i = 0; i < segments - 1; i++) {
    const a = i * 2
    index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
  }
  const last = (segments - 1) * 2
  index.push(last, last + 1, segments * 2)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  geometry.setIndex(index)
  return geometry
}

/** What three passes each light's `direct` (LightsNode.setupDirectLight) */
type DirectLight = Parameters<PhysicalLightingModel['direct']>[0]

/**
 * The physical lighting, so every light (the sun or the moon, lamps, torches) lights the blades and glints off them
 * where its reflection meets the eye, with each light also shining through blades lit from behind: most when looking
 * towards the light through them, as a field glows against a low sun or a lamp
 */
class GrassLightingModel extends PhysicalLightingModel {
  constructor(private readonly translucency: N) {
    super()
  }

  direct(light: DirectLight, builder: NodeBuilder) {
    super.direct(light, builder)
    const { lightDirection, lightColor, reflectedLight } = light as N
    // The normal faces the eye (createGrassMaterial): a light on the blade's far side is behind it
    const behind = clamp(dot(normalView, lightDirection).negate(), 0, 1)
    const towards = pow(clamp(dot(positionViewDirection, lightDirection).negate(), 0, 1), 4)
    const through = behind.mul(towards.mul(0.75).add(0.25))
    // Light through a leaf comes out yellower than what it reflects
    const tint = diffuseColor.rgb.mul(vec3(1.1, 1.25, 0.7))
    reflectedLight.directDiffuse.addAssign(lightColor.mul(tint).mul(through).mul(this.translucency))
  }
}

/** A standard material lit by GrassLightingModel */
class GrassNodeMaterial extends MeshStandardNodeMaterial {
  static get type() {
    return 'GrassNodeMaterial'
  }

  translucencyNode: N = null

  setupLightingModel(): PhysicalLightingModel {
    return new GrassLightingModel(this.translucencyNode ?? float(0))
  }
}

/**
 * The blades' material: each blade placed by its `bladeOffset` and `bladeParams` (turn, height, width, random),
 * leaning, shaded and of the type its `bladeClump` says (lean x, z, shade, type),
 * bent by the wind (its direction and gusts rolling across the field, and waves running through it downwind), a little
 * sway of its own, and pushed aside by the push points. Lit by its own bent, rounded surface (GrassLightingModel): the
 * sun, the moon and every lamp catch on the blades turned the right way, and shine through those lit from behind.
 * Far away the normals ease towards straight up, lit like the ground, so the far grass doesn't sparkle. Edge-on blades
 * are drawn wider, so a field seen along its blades stays full. `widthScale` widens the far chunks' fewer blades
 */
export function createGrassMaterial(u: GrassUniforms, push: PushPoints, widthScale: number): MeshStandardNodeMaterial {
  const material = new GrassNodeMaterial({ side: DoubleSide, metalness: 0 })
  const t = uv().y
  /** The blade's type: its look is that type's */
  const typeOf = () => int(attribute('bladeClump', 'vec4').w)
  material.roughnessNode = u.typeTip.element(typeOf()).w
  material.translucencyNode = u.typeMotion.element(typeOf()).z
  /** The blade's normal at each vertex, world space */
  const bladeNormal = varyingProperty('vec3', 'vBladeNormal')

  material.positionNode = Fn(() => {
    const offset = attribute('bladeOffset', 'vec3').toVar()
    const params = attribute('bladeParams', 'vec4').toVar()
    const clump = attribute('bladeClump', 'vec4').toVar()
    const motion = u.typeMotion.element(int(clump.w)).toVar()
    const local = attribute('position', 'vec3')
    const h = local.y

    // Shorter towards the far end of the distance it's drawn out to, so blades don't pop out
    const distance = length(offset.xz.sub(cameraPosition.xz)).toVar()
    const fade = float(1).sub(smoothstep(u.maxDistance.mul(0.8), u.maxDistance, distance))
    const height = params.y.mul(fade).toVar()
    const width = params.z.mul(widthScale).toVar()

    // The wind here: the Wind's, stronger or weaker and turned a little from place to place (the wind field: patches
    // of layered noise drifting downwind and changing as they go), as game code gets it from skyState.windAt
    const wind = windFieldTexture().sample(offset.xz).mul(u.windShare).toVar()
    const speed = length(wind).toVar()
    const dir = select(speed.greaterThan(0.01), wind.div(max(speed, 0.01)), vec2(1, 0)).toVar()
    const windBend = clamp(speed.div(14), 0, 1.4).mul(motion.x).toVar()
    // Waves running downwind through the field, as fast as the wind and swinging more the harder it blows
    const wave = sin(dot(offset.xz, u.waveDirection).sub(u.wavePhase).mul(Math.PI * 2 / WAVE_LENGTH).add(params.w.mul(0.8)))
    const waveBend = wave.mul(0.5).add(0.5).mul(windBend).mul(WAVE_SWING)
    // Each blade's own lean and sway, in its own direction
    const ownAngle = params.w.mul(Math.PI * 2)
    const own = vec2(cos(ownAngle), sin(ownAngle))
    const sway = sin(u.time.mul(params.w.mul(0.8).add(1.3)).add(params.w.mul(17)).add(offset.x.mul(0.3))).mul(motion.y).mul(0.35)
    // Its lean at rest: its own, or out from its clump's middle
    const bend = dir.mul(windBend.add(waveBend)).add(own.mul(sway)).add(clump.xy).toVar()

    // Pushed away from the push points
    push.forEach(offset, (influence: N, dist: N, point: N) => {
      const away = select(dist.greaterThan(0.001), offset.xz.sub(point.xz).div(max(dist, 0.001)), own)
      bend.addAssign(away.mul(influence).mul(1.6))
    })

    const amount = min(length(bend), 1.4).toVar()
    const bendDir = select(amount.greaterThan(0.001), bend.div(max(length(bend), 0.001)), own).toVar()
    // Along a curve: out by the square of the height, down so the blade keeps about its length. And the curve's slope
    // there, for the normal
    const out = height.mul(amount).mul(pow(h, 2)).mul(0.85)
    const up = height.mul(h).mul(float(1).sub(amount.mul(amount).mul(h).mul(0.3)))
    const outSlope = height.mul(amount).mul(h).mul(1.7)
    const upSlope = height.mul(float(1).sub(amount.mul(amount).mul(h).mul(0.6)))

    // Across the blade, and wider the more edge-on it is seen: the extra goes across the view
    const acrossDir = vec2(cos(params.x), sin(params.x)).toVar()
    const toCamera = normalize(cameraPosition.xz.sub(offset.xz).add(vec2(0.0001, 0))).toVar()
    const edgeOn = float(1).sub(abs(dot(vec2(acrossDir.y.negate(), acrossDir.x), toCamera)))
    const thicken = vec2(toCamera.y.negate(), toCamera.x).mul(local.x).mul(width).mul(edgeOn).mul(THICKENING)
    const across = acrossDir.mul(local.x).mul(width).add(thicken)

    // The normal: across the blade crossed with up along it, turned out towards the edges to round it, and towards
    // straight up with distance
    const tangent = normalize(vec3(bendDir.x.mul(outSlope), upSlope, bendDir.y.mul(outSlope)))
    const side = vec3(acrossDir.x, 0, acrossDir.y)
    const flat = normalize(cross(side, tangent))
    const rounded = normalize(flat.add(side.mul(local.x.mul(2 * ROUNDING))))
    const far = smoothstep(u.maxDistance.mul(0.25), u.maxDistance.mul(0.9), distance).mul(0.7)
    bladeNormal.assign(normalize(mix(rounded, vec3(0, 1, 0), far)))

    return vec3(offset.x.add(across.x).add(bendDir.x.mul(out)), offset.y.add(up), offset.z.add(across.y).add(bendDir.y.mul(out)))
  })()

  // Turned to face the eye: a blade has two sides, and the one seen is the one lit
  material.normalNode = Fn(() => {
    const n = normalize(bladeNormal).toVar()
    const toEye = cameraPosition.sub(positionWorld)
    return transformNormalToView(select(dot(n, toEye).lessThan(0), n.negate(), n))
  })()

  material.colorNode = Fn(() => {
    // Its type's colours, in its shade: mostly its clump's
    const clump = attribute('bladeClump', 'vec4')
    const base = u.typeBase.element(int(clump.w))
    const tip = u.typeTip.element(int(clump.w))
    const color = mix(base.xyz, tip.xyz, pow(t, 1.2)).mul(clump.z.sub(0.5).mul(base.w).add(1))
    // Darker down among the blades
    return vec4(color.mul(mix(0.45, 1, t)), 1)
  })()

  return material
}
