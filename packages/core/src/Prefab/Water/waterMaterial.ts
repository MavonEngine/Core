import type { PushPoints } from '../../Shaders/Nodes/pushPoints'
import type { Bool, Float, Vec2 } from '../../Shaders/Nodes/types'
import * as tsl from 'three/tsl'
import { Color, DoubleSide, MeshStandardNodeMaterial, Vector2, Vector3, Vector4 } from 'three/webgpu'
import { valueNoise2D } from '../../Shaders/Nodes/noise'
import { retype } from '../../Shaders/Nodes/types'
import { cloudReflection } from '../Sky/Clouds'
import { RING_GROWTH } from './waterGeometry'
import { MAX_SHAPE_POINTS } from './waterShape'

const {
  abs,
  Discard,
  If,
  Loop,
  int,
  uniformArray,
  cameraFar,
  cameraPosition,
  faceDirection,
  frontFacing,
  cameraNear,
  clamp,
  cos,
  dot,
  length,
  exp,
  float,
  Fn,
  max,
  mix,
  normalize,
  reflect,
  perspectiveDepthToViewZ,
  positionLocal,
  positionView,
  positionWorld,
  pow,
  screenUV,
  select,
  sin,
  smoothstep,
  transformNormalToView,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
  viewportDepthTexture,
  viewportSharedTexture,
  modelWorldMatrix,
} = tsl
type Reflector = ReturnType<typeof tsl.reflector>

/** Waves summed for the surface */
export const WAVE_COUNT = 4
/** For how fast waves of a length travel (deep water: ω² = g·k) */
export const GRAVITY = 9.81

export function createWaterUniforms() {
  return {
    time: uniform(0),
    /** Per wave: direction x, direction z, amplitude (m), wavenumber (rad/m) */
    waves: Array.from({ length: WAVE_COUNT }, () => uniform(new Vector4(1, 0, 0, 1))),
    /**
     * Per wave: how far it has travelled (rad), added up frame by frame on the CPU. Not wavenumber × speed × time: then
     * any change of a wave's length or direction moves its crests by an amount that grows with the time, and the sea
     * jumps (with the Wind's gusts, every frame)
     */
    phases: Array.from({ length: WAVE_COUNT }, () => uniform(0)),
    /** Per wave: how fast its phase moves (rad/s), to know where the waves were a moment ago */
    speeds: Array.from({ length: WAVE_COUNT }, () => uniform(0)),
    /** The calm surface's height (m) */
    level: uniform(0),
    /** How high above the calm level the shore is wet (m): see Water's wetLine */
    wetLine: uniform(0),
    /** How sharp the crests are, 0 – 1 */
    choppiness: uniform(0.6),
    /** Small ripples on top, 0 – 1 */
    ripples: uniform(0.4),
    deepColor: uniform(new Color()),
    shallowColor: uniform(new Color()),
    /** Metres of water through which most of the light behind it is gone */
    clarity: uniform(4),
    /** How far the water bends what's seen through it */
    refraction: uniform(0.03),
    foamWidth: uniform(0.6),
    foam: uniform(1),
    /** The ring mesh's centre (under the camera) and its spacing there (m) */
    center: uniform(new Vector3()),
    spacing: uniform(0.5),
    /** The outline's bounds in world x and z, which the mesh is clamped to while `bounded` is 1 (0: an ocean) */
    extentMin: uniform(new Vector2(-1, -1)),
    extentMax: uniform(new Vector2(1, 1)),
    bounded: uniform(1),
    /** The outline's points (world x, z), `shapeCount` of them: the surface is cut to it per pixel */
    shapePoints: Array.from({ length: MAX_SHAPE_POINTS }, () => new Vector2()),
    shapeCount: uniform(4),
    /** 1: the clouds show in it, while there are Clouds */
    reflectClouds: uniform(1),
  }
}

export type WaterUniforms = ReturnType<typeof createWaterUniforms>

/**
 * The sea's surface at world (x, z): how far it's lifted and pushed (Gerstner waves), and its normal from the same sum.
 * Evaluated at the vertices for the shape, and again per pixel for the light, so it looks as fine-grained as the
 * waves are whatever the mesh's resolution
 */
function gerstner(u: WaterUniforms, xz: Vec2, spacing?: Float) {
  const offset = vec3(0).toVar()
  const nx = float(0).toVar()
  const nz = float(0).toVar()
  const ny = float(1).toVar()
  u.waves.forEach((wave, i) => {
    const dir = wave.xy
    const k = wave.w
    // Where the mesh is too coarse for a wave (fewer than about 6 vertices along it, far from the camera) it doesn't
    // lift the mesh: sampled that sparsely it would only shimmer. Its light, worked out per pixel, still shows it
    const amplitude = spacing
      ? wave.z.mul(smoothstep(spacing.mul(3), spacing.mul(6), float(Math.PI * 2).div(k)))
      : wave.z
    const theta = k.mul(dot(dir, xz)).sub(u.phases[i])
    // Steepness: sharper crests with choppiness, never looping over themselves
    const q = clamp(u.choppiness.div(max(k.mul(amplitude).mul(WAVE_COUNT), 1e-4)), 0, 1)
    const c = cos(theta)
    const s = sin(theta)
    offset.addAssign(vec3(dir.x.mul(q).mul(amplitude).mul(c), amplitude.mul(s), dir.y.mul(q).mul(amplitude).mul(c)))
    const wa = k.mul(amplitude)
    nx.subAssign(dir.x.mul(wa).mul(c))
    nz.subAssign(dir.y.mul(wa).mul(c))
    ny.subAssign(q.mul(wa).mul(s))
  })
  return {
    offset,
    normal: vec3(nx, ny, nz),
  }
}

/** The outline's points as the shaders read them, one array per water's uniforms */
const outlines = new WeakMap<WaterUniforms, ReturnType<typeof uniformArray<'vec2'>>>()

/**
 * Whether world (x, z) is in the water: inside its outline (even-odd: how many of its edges a ray along +x crosses),
 * or anywhere for an ocean
 */
export function insideOutline(u: WaterUniforms, xz: Vec2): Bool {
  let shape = outlines.get(u)
  if (!shape) {
    shape = uniformArray<'vec2'>(u.shapePoints, 'vec2')
    outlines.set(u, shape)
  }
  const points = shape
  return Fn(() => {
    const p = vec2(xz).toVar()
    const inside = int(0).toVar()
    Loop(MAX_SHAPE_POINTS, ({ i }) => {
      If(i.greaterThanEqual(retype<'int'>(u.shapeCount)), () => {
        tsl.Break()
      })
      const a = points.element(i).toVar()
      const b = points.element(select(i.equal(int(u.shapeCount).sub(1)), int(0), i.add(1))).toVar()
      const crosses = retype<'int'>(a.y.greaterThan(p.y)).notEqual(retype<'int'>(b.y.greaterThan(p.y)))
      If(crosses.and(p.x.lessThan(b.x.sub(a.x).mul(p.y.sub(a.y)).div(b.y.sub(a.y)).add(a.x))), () => {
        inside.assign(int(1).sub(inside))
      })
    })
    return u.bounded.lessThan(0.5).or(inside.equal(1))
  })()
}

/**
 * The water: Gerstner waves (from the Wind while there is one), small ripples and rings around the push points on top.
 * A physical surface: it reflects the scene's environment (the Sky's light of itself, when there is one) and the sun.
 * Behind it, the scene shows through bent by the waves and tinted by how deep the water is there (from the scene's
 * depth), fading to the deep colour; where it meets the ground or anything standing in it, foam
 */
export function createWaterMaterial(u: WaterUniforms, push: PushPoints, reversedDepth: boolean, terrainReflection?: Reflector): MeshStandardNodeMaterial {
  // Both sides: from under the water its surface shows too
  const material = new MeshStandardNodeMaterial({
    transparent: true,
    metalness: 0,
    roughness: 0.04,
    side: DoubleSide,
  })

  // Where each vertex would be on a calm sea, clipped to the water's extent: the waves are sampled there
  const ring = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz
  // How far apart the rings are here
  const spacing = max(u.spacing, length(ring.xz.sub(u.center.xz)).mul(RING_GROWTH))
  // Clamped to the outline's bounds widened by a couple of cells: the triangles a clamp squashes fold over each other,
  // and clamped to the bounds themselves they did so right at the water's edge, overlapping and flickering. Out here
  // they're past the outline, where the surface is cut away
  const margin = spacing.mul(2)
  const clipped = select(u.bounded.greaterThan(0.5), clamp(ring.xz, u.extentMin.sub(margin), u.extentMax.add(margin)), ring.xz)
  const base = vec3(clipped.x, ring.y, clipped.y)
  const vBase = varying(base.xz)
  material.positionNode = Fn(() => {
    const { offset } = gerstner(u, base.xz, spacing)
    return positionLocal.add(base.sub(ring)).add(offset)
  })()

  const surfaceNormal = Fn(() => {
    const xz = vBase
    const normal = gerstner(u, xz).normal.toVar()
    // Ripples: two layers of noise drifting apart, as a slope
    const ripple = (scale: number, speed: number, dir: [number, number]) => {
      const p = xz.mul(scale).add(vec2(...dir).mul(u.time.mul(speed)))
      const e = 0.15
      const h = valueNoise2D(p)
      return vec2(valueNoise2D(p.add(vec2(e, 0))).sub(h), valueNoise2D(p.add(vec2(0, e))).sub(h)).div(e)
    }
    const slope = ripple(0.9, 0.35, [1, 0.4]).add(ripple(2.3, 0.6, [-0.5, 1])).mul(u.ripples.mul(0.12))
    // Rings spreading from the push points
    push.forEach(vec3(xz.x, 0, xz.y), (influence, dist, point) => {
      const away = xz.sub(point.xz).div(max(dist, 0.001))
      slope.addAssign(away.mul(cos(dist.mul(8).sub(u.time.mul(4)))).mul(influence).mul(0.35))
    })
    return normalize(vec3(normal.x.sub(slope.x), normal.y, normal.z.sub(slope.y)))
  })().toVar()

  // Seen from below, the surface faces down
  material.normalNode = transformNormalToView(surfaceNormal.mul(faceDirection))

  /** How much water lies between the surface and the scene behind it, along the view, at screen point `at` */
  const thicknessAt = (at: Vec2) => {
    const raw = viewportDepthTexture(at).x
    const depth = reversedDepth
      ? float(1).sub(raw)
      : raw
    const sceneZ = perspectiveDepthToViewZ(depth, cameraNear, cameraFar)
    return positionView.z.sub(sceneZ)
  }

  const thickness = max(thicknessAt(screenUV), 0).toVar()
  // Bent by the waves, unless what would be seen there is in front of the water
  const bent = screenUV.add(surfaceNormal.xz.mul(u.refraction).mul(clamp(thickness, 0, 1))).toVar()
  const seen = select(thicknessAt(bent).greaterThan(0), bent, screenUV)
  const through = exp(thickness.negate().div(max(u.clarity, 0.01))).toVar()

  // Foam where the water meets something, broken up by noise
  const foamNoise = valueNoise2D(positionWorld.xz.mul(1.7).add(u.time.mul(0.3)))
  const foam = float(1).sub(smoothstep(0, max(u.foamWidth, 0.01), thickness.add(foamNoise.mul(u.foamWidth).mul(0.6)))).mul(u.foam).toVar()

  // From below: what's above shows only through a window overhead (Snell's: light from above the water comes down within
  // about 48.6° of straight up), all the light from above gathered there, so brighter; further out the surface mirrors
  // the water below it
  const view = normalize(cameraPosition.sub(positionWorld))
  const snell = smoothstep(0.64, 0.72, abs(dot(view, surfaceNormal))).toVar()
  const fromBelow = screenUV.sub(surfaceNormal.xz.mul(u.refraction).mul(2))

  // Outside the outline: no water. Even-odd: how many of its edges a ray along +x from here crosses
  const outside = insideOutline(u, vBase).not()

  // What it mirrors besides the sky (which it reflects as any physical material does): the clouds, along each
  // pixel's reflected ray, and with `terrainReflection` (a mirror pass of the terrains alone) the terrain. Where they
  // cover the sky they take the sky's reflection's place, as strong as the Fresnel term says
  // Along a calmer normal than the light's: the waves' detail would scatter each pixel's ray over the sky, and what's
  // mirrored would break into speckles; real water mirrors the clouds and the banks as broad wavering shapes
  const calm = normalize(mix(vec3(0, 1, 0), surfaceNormal, 0.3))
  const reflected = reflect(view.negate(), calm).toVar()
  const clouds = select(u.reflectClouds.greaterThan(0.5), cloudReflection(positionWorld, reflected), vec4(0)).toVar()
  let mirrored = clouds.rgb
  let cover = clouds.a
  if (terrainReflection) {
    terrainReflection.uvNode = terrainReflection.uvNode!.add(calm.xz.mul(0.05))
    mirrored = mix(clouds.rgb, terrainReflection.rgb, terrainReflection.a)
    cover = max(clouds.a, terrainReflection.a)
  }
  const fresnel = float(0.02).add(pow(float(1).sub(max(dot(calm, view), 0)), 5).mul(0.98))
  material.emissiveNode = select(frontFacing, mirrored.mul(cover).mul(fresnel), vec3(0))
  // The sky's reflection (the environment's) goes where something else is mirrored instead
  material.aoNode = select(frontFacing, float(1).sub(cover.mul(0.9)), float(1))

  // The body of the water, lit as a surface: deep colour, white foam
  material.colorNode = Fn(() => {
    If(outside, () => {
      Discard()
    })
    return vec4(select(frontFacing, mix(u.deepColor, vec3(0.9), foam), u.deepColor.mul(0.6)), 1)
  })()
  // What shows through it: the scene behind, tinted the more water there is
  material.backdropNode = select(frontFacing, viewportSharedTexture(seen).rgb.mul(mix(u.shallowColor, vec3(1), pow(through, 0.5))), viewportSharedTexture(fromBelow).rgb.mul(mix(u.shallowColor, vec3(1), 0.7)).mul(1.8))
  material.backdropAlphaNode = select(frontFacing, through.mul(float(1).sub(foam)), snell)

  return material
}
