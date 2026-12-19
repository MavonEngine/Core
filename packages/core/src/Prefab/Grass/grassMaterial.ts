import type { NodeBuilder } from 'three/webgpu'
import type { PushPoints } from '../../Shaders/Nodes/pushPoints'
import type { Float } from '../../Shaders/Nodes/types'
import * as tsl from 'three/tsl'
import { DoubleSide, MeshStandardNodeMaterial, PhysicalLightingModel, Vector2, Vector4 } from 'three/webgpu'
import { retype } from '../../Shaders/Nodes/types'
import { windFieldTexture } from '../Sky/windFieldNode'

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
  floor,
  fract,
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
} = tsl

/** The most grass types a layer's material has room for (MAX_GRASS_TYPES) */
const TYPE_SLOTS = 16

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
    typeBase: uniformArray<'vec4'>(slots(), 'vec4'),
    typeTip: uniformArray<'vec4'>(slots(), 'vec4'),
    typeMotion: uniformArray<'vec4'>(slots(), 'vec4'),
    /** Each type's heads: their colour and a spike's length (of the blade); a flower's middle and the head's width */
    typeHead: uniformArray<'vec4'>(slots(), 'vec4'),
    typeHeadCentre: uniformArray<'vec4'>(slots(), 'vec4'),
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
/** Florets across and along a spike (grassGeometry's spikeGeometry): its grain */
const SPIKE_FLORETS = [6, 40] as const

/** The floret a point of a spike is in: where in the grid of them (`at`, whole numbers a floret), and a 0 – 1 of its own */
function spikeFloret() {
  const at = vec2(uv().x.mul(SPIKE_FLORETS[0]), uv().y.mul(SPIKE_FLORETS[1]))
  const cell = floor(at)
  const random = fract(sin(dot(cell.add(attribute('bladeParams', 'vec4').w.mul(37)), vec2(12.9898, 78.233))).mul(43758.5453))
  return { at, random }
}
/** The wind's waves through the grass: metres a wave, and their swing against the wind's bend */
export const WAVE_LENGTH = 7
const WAVE_SWING = 0.3

/** What three passes each light's `direct` (LightsNode.setupDirectLight) */
type DirectLight = Parameters<PhysicalLightingModel['direct']>[0]

/**
 * The physical lighting, so every light (the sun or the moon, lamps, torches) lights the blades and glints off them
 * where its reflection meets the eye, with each light also shining through blades lit from behind: most when looking
 * towards the light through them, as a field glows against a low sun or a lamp
 */
class GrassLightingModel extends PhysicalLightingModel {
  constructor(private readonly translucency: Float) {
    super()
  }

  override direct(light: DirectLight, builder: NodeBuilder) {
    super.direct(light, builder)
    // three types a light's nodes as of no known type: they are a direction and a colour
    const lightDirection = retype<'vec3'>(light.lightDirection)
    const lightColor = retype<'vec3'>(light.lightColor)
    const directDiffuse = retype<'vec3'>(light.reflectedLight.directDiffuse)
    // The normal faces the eye (createGrassMaterial): a light on the blade's far side is behind it
    const behind = clamp(dot(normalView, lightDirection).negate(), 0, 1)
    const towards = pow(clamp(dot(positionViewDirection, lightDirection).negate(), 0, 1), 4)
    const through = behind.mul(towards.mul(0.75).add(0.25))
    // Light through a leaf comes out yellower than what it reflects
    const tint = diffuseColor.rgb.mul(vec3(1.1, 1.25, 0.7))
    directDiffuse.addAssign(lightColor.mul(tint).mul(through).mul(this.translucency))
  }
}

/** A standard material lit by GrassLightingModel */
class GrassNodeMaterial extends MeshStandardNodeMaterial {
  static override get type() {
    return 'GrassNodeMaterial'
  }

  translucencyNode: Float | null = null

  override setupLightingModel(): PhysicalLightingModel {
    return new GrassLightingModel(this.translucencyNode ?? float(0))
  }
}

/** What a grass material draws: blades, or the heads on their tips (spikeGeometry, flowerGeometry) */
export type GrassPart = 'blade' | 'spike' | 'flower'

/**
 * The blades' material: each blade placed by its `bladeOffset` and `bladeParams` (turn, height, width, random),
 * leaning, shaded and of the type its `bladeClump` says (lean x, z, shade, type),
 * bent by the wind (its direction and gusts rolling across the field, and waves running through it downwind), a little
 * sway of its own, and pushed aside by the push points. Lit by its own bent, rounded surface (GrassLightingModel): the
 * sun, the moon and every lamp catch on the blades turned the right way, and shine through those lit from behind.
 * Far away the normals ease towards straight up, lit like the ground, so the far grass doesn't sparkle. Edge-on blades
 * are drawn wider, so a field seen along its blades stays full. `widthScale` widens the far chunks' fewer blades.
 *
 * With `part` a head, the same blades' heads instead: bent along the same curve, so they ride their stems in the wind.
 * A spike along the top of it, a flower on its tip facing the way the stem points, in its type's head colours
 */
export function createGrassMaterial(u: GrassUniforms, push: PushPoints, widthScale: number, part: GrassPart = 'blade'): MeshStandardNodeMaterial {
  const material = new GrassNodeMaterial({ side: DoubleSide, metalness: 0 })
  const t = uv().y
  /** The blade's type: its look is that type's */
  const typeOf = () => int(attribute('bladeClump', 'vec4').w)
  material.roughnessNode = u.typeTip.element(typeOf()).w
  material.translucencyNode = u.typeMotion.element(typeOf()).z
  if (part === 'spike') {
    // Not a solid surface but a stalk with florets thick about it: dense, overlapping grains, thinning out towards the
    // edges, so a seed head or a plume reads as grainy and its outline breaks up. Cut out, so drawn in any order; matte,
    // so the grains don't glint like coins
    material.alphaTest = 0.5
    material.opacityNode = Fn(() => {
      const floret = spikeFloret()
      const across = abs(uv().x.sub(0.5)).mul(2)
      const core = across.lessThan(0.25)
      const grain = length(fract(floret.at).sub(0.5)).lessThan(floret.random.mul(0.25).add(0.45).mul(float(1.15).sub(across.mul(0.5))))
      return select(core.or(grain), float(1), float(0))
    })()
    material.roughnessNode = max(u.typeTip.element(typeOf()).w, 0.85)
  }

  /** The blade's normal at each vertex, world space */
  const bladeNormal = varyingProperty('vec3', 'vBladeNormal')

  material.positionNode = Fn(() => {
    const offset = attribute('bladeOffset', 'vec3').toVar()
    const params = attribute('bladeParams', 'vec4').toVar()
    const clump = attribute('bladeClump', 'vec4').toVar()
    const type = int(clump.w).toVar()
    const motion = u.typeMotion.element(type).toVar()
    const local = attribute('position', 'vec3')

    // Shorter towards the far end of the distance it's drawn out to, so blades don't pop out
    const distance = length(offset.xz.sub(cameraPosition.xz)).toVar()
    const fade = float(1).sub(smoothstep(u.maxDistance.mul(0.8), u.maxDistance, distance)).toVar()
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
    push.forEach(offset, (influence, dist, point) => {
      const away = select(dist.greaterThan(0.001), offset.xz.sub(point.xz).div(max(dist, 0.001)), own)
      bend.addAssign(away.mul(influence).mul(1.6))
    })

    const amount = min(length(bend), 1.4).toVar()
    const bendDir = select(amount.greaterThan(0.001), bend.div(max(length(bend), 0.001)), own).toVar()
    /**
     * The stem's middle at `h` (0 at its root, 1 at its tip) along its curve: out by the square of the height, down so
     * the blade keeps about its length. And the curve's way there
     */
    const along = (h: Float) => {
      const out = height.mul(amount).mul(pow(h, 2)).mul(0.85)
      const up = height.mul(h).mul(float(1).sub(amount.mul(amount).mul(h).mul(0.3)))
      const outSlope = height.mul(amount).mul(h).mul(1.7)
      const upSlope = height.mul(float(1).sub(amount.mul(amount).mul(h).mul(0.6)))
      return {
        point: vec3(offset.x.add(bendDir.x.mul(out)), offset.y.add(up), offset.z.add(bendDir.y.mul(out))),
        tangent: normalize(vec3(bendDir.x.mul(outSlope), upSlope, bendDir.y.mul(outSlope).add(0.00001))),
      }
    }

    const acrossDir = vec2(cos(params.x), sin(params.x)).toVar()
    const side = vec3(acrossDir.x, 0, acrossDir.y).toVar()
    const far = smoothstep(u.maxDistance.mul(0.25), u.maxDistance.mul(0.9), distance).mul(0.7)

    if (part === 'spike') {
      // Along the top of the stem, as thick as its type says, round about it
      const head = u.typeHead.element(type)
      const headWidth = u.typeHeadCentre.element(type).w.mul(fade)
      const { point, tangent } = along(float(1).sub(head.w).add(local.y.mul(head.w)))
      const other = normalize(cross(tangent, side)).toVar()
      const outward = side.mul(local.x).add(other.mul(local.z))
      bladeNormal.assign(normalize(mix(normalize(outward.mul(4).add(tangent.mul(local.y.sub(0.5)))), vec3(0, 1, 0), far)))
      return point.add(outward.mul(headWidth))
    }

    if (part === 'flower') {
      // On the tip, facing the way the stem points
      const headWidth = u.typeHeadCentre.element(type).w.mul(fade)
      const { point, tangent } = along(float(1))
      const flat = normalize(side.sub(tangent.mul(dot(side, tangent)))).toVar()
      const other = cross(tangent, flat).toVar()
      const outward = flat.mul(local.x).add(other.mul(local.z))
      bladeNormal.assign(normalize(mix(normalize(tangent.add(outward.mul(0.8))), vec3(0, 1, 0), far)))
      return point.add(outward.add(tangent.mul(local.y)).mul(headWidth))
    }

    // The blade: across it, and wider the more edge-on it is seen (the extra goes across the view)
    const h = local.y
    const { point, tangent } = along(h)
    const toCamera = normalize(cameraPosition.xz.sub(offset.xz).add(vec2(0.0001, 0))).toVar()
    const edgeOn = float(1).sub(abs(dot(vec2(acrossDir.y.negate(), acrossDir.x), toCamera)))
    const thicken = vec2(toCamera.y.negate(), toCamera.x).mul(local.x).mul(width).mul(edgeOn).mul(THICKENING)
    const across = acrossDir.mul(local.x).mul(width).add(thicken)

    // The normal: across the blade crossed with up along it, turned out towards the edges to round it, and towards
    // straight up with distance
    const flat = normalize(cross(side, tangent))
    const rounded = normalize(flat.add(side.mul(local.x.mul(2 * ROUNDING))))
    bladeNormal.assign(normalize(mix(rounded, vec3(0, 1, 0), far)))

    return point.add(vec3(across.x, 0, across.y))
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
    const type = int(clump.w)
    const base = u.typeBase.element(type)
    const shade = clump.z.sub(0.5).mul(base.w).add(1)
    if (part === 'spike') {
      // Darker at its foot and in at its core, each floret a little lighter or darker than the next
      const head = u.typeHead.element(type).xyz
      const inside = float(1).sub(abs(uv().x.sub(0.5)).mul(2))
      const floret = spikeFloret().random.mul(0.35).add(0.8)
      return vec4(head.mul(mix(0.7, 1, t)).mul(mix(1, 0.75, inside)).mul(floret).mul(shade), 1)
    }
    if (part === 'flower') {
      // The middle, then the petals
      const out = uv().x
      const petals = u.typeHead.element(type).xyz
      const middle = u.typeHeadCentre.element(type).xyz
      return vec4(mix(middle, petals, smoothstep(0.25, 0.4, out)).mul(shade), 1)
    }
    const tip = u.typeTip.element(type)
    const color = mix(base.xyz, tip.xyz, pow(t, 1.2)).mul(shade)
    // Darker down among the blades
    return vec4(color.mul(mix(0.45, 1, t)), 1)
  })()

  return material
}
