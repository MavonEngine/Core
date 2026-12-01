import type { Camera, Node, PerspectiveCamera, TextureNode, WebGPURenderer } from 'three/webgpu'
import * as tsl from 'three/tsl'
import { Color, ColorManagement, HalfFloatType, LinearFilter, Matrix4, NodeMaterial, RenderTarget, Texture, Vector3 } from 'three/webgpu'
import { drawQuad } from './quad'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const {
  abs,
  acos,
  Break,
  clamp,
  cos,
  dot,
  exp,
  float,
  floor,
  Fn,
  fract,
  If,
  length,
  Loop,
  max,
  min,
  mix,
  normalize,
  output,
  positionWorld,
  pow,
  renderGroup,
  select,
  sin,
  sqrt,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} = tsl as any
// TSL expressions
type N = any

/*
 * The air: a physically based sky and aerial perspective, after Hillaire, "A Scalable and Production Ready Sky and
 * Atmosphere Rendering Technique" (EGSR 2020), the model behind Unreal's SkyAtmosphere.
 *   - Rayleigh scattering (blue) and Mie scattering (haze) thinning out with height, ozone absorbing at 10 - 40 km,
 *     over a planet the Earth's size
 *   - transmittance LUT: how much light gets through to the top of the atmosphere, by height and angle; multiple-
 *     scattering LUT: the light scattered more than once. Both depend on the air only, drawn again when it changes
 *   - sky-view LUT: the whole sky from the camera's height, by zenith and azimuth from the sun, each frame (Sky)
 *   - aerial perspective: the light scattered in and let through between the camera and 32 depth slices of its view,
 *     each frame, in one 2D atlas (Atmosphere). Every material with `fog` looks up its own pixel in it
 * The shaders work in kilometres; the world's metres are converted at the camera, which sits at its height above
 * `groundLevel`. One air per game: the Atmosphere prefab sets it, the Sky and the Sun use it with or without one.
 */

/** The air's settings, which the Atmosphere prefab exposes */
export interface AirSettings {
  /** Aerosols, times a very clear day's: 1 crisp, 8 a summer haze, 30 fog-like */
  haze: number
  /** Rayleigh scattering (the blue of the sky), times the Earth's */
  rayleigh: number
  /** The world's height (m) that counts as sea level: the camera's altitude in the air is measured from it */
  groundLevel: number
  /** How much thicker the air is over distance than the real one, so a small scene gets haze: 1 is real */
  distanceScale: number
  /** The ground's colour beyond the scene, seen below the horizon (linear RGB) */
  groundAlbedo: [number, number, number]
}

export const AIR_DEFAULTS: AirSettings = {
  haze: 8,
  rayleigh: 1,
  groundLevel: 0,
  distanceScale: 1,
  groundAlbedo: [0.13, 0.15, 0.12],
}

const EARTH = {
  /** planet and atmosphere radii (km) */
  bottom: 6360,
  top: 6460,
  /** Rayleigh scattering per km at the ground (RGB), and the height it thins out over (km) */
  rayleigh: [5.802e-3, 13.558e-3, 33.1e-3] as const,
  rayleighHeight: 8,
  /** Mie (aerosol) scattering and extinction per km at the ground for a very clear day, its height (km), anisotropy */
  mieScattering: 3.996e-3,
  mieExtinction: 4.44e-3,
  mieHeight: 1.2,
  mieG: 0.8,
  /** ozone absorption per km at its peak (25 km) */
  ozone: [0.65e-3, 1.881e-3, 0.085e-3] as const,
}

const TRANSMITTANCE = { width: 256, height: 64 }
const MULTI_SCATTERING = 32
const SKY_VIEW = { width: 192, height: 108 }
/** aerial perspective: SIZE² texels per slice, SLICES slices spaced quadratically out to `distance` (m, real air) */
export const AERIAL = { size: 32, slices: 32, distance: 32000 }

const settings: AirSettings = {
  ...AIR_DEFAULTS,
  groundAlbedo: [...AIR_DEFAULTS.groundAlbedo],
}

/** the air's uniforms (lengths in km) */
const air = {
  bottom: uniform(EARTH.bottom),
  top: uniform(EARTH.top),
  rayleigh: uniform(new Vector3(...EARTH.rayleigh)),
  rayleighHeight: uniform(EARTH.rayleighHeight),
  mieScattering: uniform(EARTH.mieScattering * AIR_DEFAULTS.haze),
  mieExtinction: uniform(EARTH.mieExtinction * AIR_DEFAULTS.haze),
  mieHeight: uniform(EARTH.mieHeight),
  mieG: uniform(EARTH.mieG),
  ozone: uniform(new Vector3(...EARTH.ozone)),
  albedo: uniform(new Vector3(...AIR_DEFAULTS.groundAlbedo)),
  cameraR: uniform(EARTH.bottom),
  /** towards the sun */
  sunDir: uniform(new Vector3(0, 1, 0)),
  /** the sun's light above the air, so that it gives `intensity` at the ground with the sun overhead */
  sunIlluminance: uniform(new Vector3(1, 1, 1)),
  /** the sky's brightness against the sun's, 1 as the air scatters it */
  skyLuminance: uniform(1),
  projInv: uniform(new Matrix4()),
  camWorld: uniform(new Matrix4()),
  /** km of air per metre of the world's, for the aerial perspective */
  kmPerMetre: uniform(0.001),
  /** how far the aerial perspective's slices reach (m) */
  aerialDistance: uniform(AERIAL.distance),
}

/** a texture node to point at a LUT later (`.value`) */
const lut = () => texture(new Texture()) as TextureNode
const tTransmittance = lut()
const tMultiScattering = lut()
const tSkyView = lut()

/**
 * The aerial perspective's inputs, shared by every material through the fog node. In three's render group, one block for
 * every object drawn (CSMShadowNode keeps its own the same way): in each object's block, objects drawn all along kept a
 * stale view after the camera turned
 */
export const aerialUniforms = {
  tAerial: lut(),
  uAerialViewProj: uniform(new Matrix4()).setGroup(renderGroup),
  uAerialCamera: uniform(new Vector3()).setGroup(renderGroup),
  uAerialDistance: uniform(AERIAL.distance).setGroup(renderGroup),
}

/** the air at distance r from the planet's centre */
function medium(r: N) {
  const h = max(r.sub(air.bottom), 0).toVar()
  const mie = exp(h.negate().div(air.mieHeight)).toVar()
  const rayleigh = air.rayleigh.mul(exp(h.negate().div(air.rayleighHeight))).toVar()
  const mieScattering = air.mieScattering.mul(mie).toVar()
  const scattering = rayleigh.add(mieScattering).toVar()
  const ozone = max(float(1).sub(abs(h.sub(25)).div(15)), 0)
  const extinction = rayleigh.add(air.mieExtinction.mul(mie)).add(air.ozone.mul(ozone)).toVar()
  return {
    rayleigh,
    mie: mieScattering,
    scattering,
    extinction,
  }
}

/** distance along the ray to a sphere around the planet's centre: the nearest ahead, -1 if none */
export const raySphere = Fn(([ro, rd, radius]: [N, N, N]) => {
  const b = dot(ro, rd).toVar()
  const c = dot(ro, ro).sub(radius.mul(radius))
  const d = b.mul(b).sub(c).toVar()
  const s = sqrt(max(d, 0)).toVar()
  const near = b.negate().sub(s)
  const far = b.negate().add(s)
  return select(d.lessThan(0), float(-1), select(near.greaterThanEqual(0), near, select(far.greaterThanEqual(0), far, float(-1))))
}).setLayout({
  name: 'raySphere',
  type: 'float',
  inputs: [
    { name: 'ro', type: 'vec3' },
    { name: 'rd', type: 'vec3' },
    { name: 'radius', type: 'float' },
  ],
})

/** a 0..1 coordinate onto the centres of a texture's first and last texels, and back */
const toTexels = (x: N, size: N) => x.mul(size.sub(1)).add(0.5).div(size)
const fromTexels = (u: N, size: N) => u.mul(size).sub(0.5).div(size.sub(1))
const transmittanceSize = vec2(TRANSMITTANCE.width, TRANSMITTANCE.height)
const multiScatteringSize = vec2(MULTI_SCATTERING, MULTI_SCATTERING)
const skyViewSize = vec2(SKY_VIEW.width, SKY_VIEW.height)

/** light let through from height r to the top of the atmosphere, towards zenith cosine mu (Bruneton's parametrisation) */
export const transmittance = Fn(([rIn, mu]: [N, N]) => {
  const r = clamp(rIn, air.bottom, air.top).toVar()
  const H = sqrt(air.top.mul(air.top).sub(air.bottom.mul(air.bottom))).toVar()
  const rho = sqrt(max(r.mul(r).sub(air.bottom.mul(air.bottom)), 0)).toVar()
  const d = max(r.negate().mul(mu).add(sqrt(max(r.mul(r).mul(mu.mul(mu).sub(1)).add(air.top.mul(air.top)), 0))), 0)
  const dMin = air.top.sub(r)
  const dMax = rho.add(H)
  const at = toTexels(vec2(d.sub(dMin).div(dMax.sub(dMin)), rho.div(H)), transmittanceSize)
  return tTransmittance.sample(at).rgb
})

/** 0 where the planet stands between p and the sun */
const sunVisible = (p: N, sun: N) => select(raySphere(p, sun, air.bottom).greaterThan(0), float(0), float(1))

/** sunlit ground at the end of a ray, per unit of sun illuminance (Lambertian) */
function groundLight(p: N, sun: N) {
  const cosSun = dot(normalize(p), sun).toVar()
  return transmittance(air.bottom, cosSun).mul(max(cosSun, 0)).mul(air.albedo).div(Math.PI)
}

/** a LUT pass's material: `fragment` built in a function, so it may declare variables and loops */
function lutMaterial(fragment: () => N) {
  const material = new NodeMaterial()
  material.fragmentNode = Fn(fragment)()
  material.depthTest = false
  material.depthWrite = false
  return material
}

function transmittancePass() {
  return lutMaterial(() => {
    const x = fromTexels(uv(), transmittanceSize)
    const H = sqrt(air.top.mul(air.top).sub(air.bottom.mul(air.bottom))).toVar()
    const rho = H.mul(x.y).toVar()
    const r = sqrt(rho.mul(rho).add(air.bottom.mul(air.bottom))).toVar()
    const dMin = air.top.sub(r)
    const dMax = rho.add(H)
    const d = dMin.add(x.x.mul(dMax.sub(dMin))).toVar()
    const mu = select(d.equal(0), float(1), clamp(H.mul(H).sub(rho.mul(rho)).sub(d.mul(d)).div(r.mul(2).mul(d)), -1, 1)).toVar()
    const ro = vec3(0, r, 0).toVar()
    const rd = vec3(sqrt(float(1).sub(mu.mul(mu))), mu, 0).toVar()
    const dt = max(raySphere(ro, rd, air.top), 0).div(40).toVar()
    const depth = vec3(0).toVar()
    Loop(40, ({ i }: { i: N }) => {
      depth.addAssign(medium(length(ro.add(rd.mul(float(i).add(0.5).mul(dt))))).extinction.mul(dt))
    })
    return vec4(exp(depth.negate()), 1)
  })
}

/**
 * Hillaire's multiple scattering: from each height and sun angle, the light arriving from 64 directions after one
 * scattering (isotropic), and the share f the air scatters on; the series 1 + f + f² + ... of further orders sums to
 * 1 / (1 - f). It brightens the sky towards the horizon and the haze, where single scattering leaves them too dark
 */
function multiScatteringPass() {
  return lutMaterial(() => {
    const x = fromTexels(uv(), multiScatteringSize)
    const cosSun = x.x.mul(2).sub(1).toVar()
    const r = mix(air.bottom.add(0.01), air.top.sub(0.01), x.y).toVar()
    const ro = vec3(0, r, 0).toVar()
    const sun = vec3(sqrt(float(1).sub(cosSun.mul(cosSun))), cosSun, 0).toVar()
    const light = vec3(0).toVar()
    const share = vec3(0).toVar()
    Loop(8, ({ i }: { i: N }) => {
      Loop(8, ({ i: j }: { i: N }) => {
        const azimuth = float(2 * Math.PI).mul(float(i).add(0.5)).div(8)
        const cosZenith = float(1).sub(float(j).add(0.5).mul(2).div(8)).toVar() // uniform over the sphere
        const sinZenith = sqrt(float(1).sub(cosZenith.mul(cosZenith)))
        const rd = vec3(cos(azimuth).mul(sinZenith), cosZenith, sin(azimuth).mul(sinZenith)).toVar()
        const tGround = raySphere(ro, rd, air.bottom).toVar()
        const tMax = select(tGround.greaterThan(0), tGround, raySphere(ro, rd, air.top))
        const dt = tMax.div(20).toVar()
        const T = vec3(1).toVar()
        Loop(20, ({ i: s }: { i: N }) => {
          const p = ro.add(rd.mul(float(s).add(0.5).mul(dt))).toVar()
          const pr = length(p).toVar()
          const m = medium(pr)
          const stepT = exp(m.extinction.negate().mul(dt)).toVar()
          const sunLight = transmittance(pr, dot(sun, p.div(pr))).mul(sunVisible(p, sun))
          const S = m.scattering.mul(sunLight).div(4 * Math.PI).toVar()
          light.addAssign(T.mul(S.sub(S.mul(stepT))).div(m.extinction))
          share.addAssign(T.mul(m.scattering.sub(m.scattering.mul(stepT))).div(m.extinction))
          T.mulAssign(stepT)
        })
        If(tGround.greaterThan(0), () => {
          light.addAssign(T.mul(groundLight(ro.add(rd.mul(tGround)), sun)))
        })
      })
    })
    return vec4(light.div(64).div(float(1).sub(share.div(64))), 1)
  })
}

const rayleighPhase = (c: N) => float(3 / (16 * Math.PI)).mul(float(1).add(c.mul(c)))
/** Cornette-Shanks */
function miePhase(c: N) {
  const g = air.mieG
  const g2 = g.mul(g)
  return float(3 / (8 * Math.PI)).mul(float(1).sub(g2)).mul(float(1).add(c.mul(c))).div(float(2).add(g2).mul(pow(float(1).add(g2).sub(g.mul(2).mul(c)), 1.5)))
}

/**
 * single scattering with the multiple-scattering LUT on top, along a ray (sky view, aerial perspective): the light scattered towards ro along rd over tMax km
 * (per unit sun illuminance), and the share let through
 */
function integrate(ro: N, rd: N, tMax: N, sun: N, steps: N) {
  const c = dot(rd, sun).toVar()
  const pR = rayleighPhase(c).toVar()
  const pM = miePhase(c).toVar()
  const dt = tMax.div(steps).toVar()
  const L = vec3(0).toVar()
  const T = vec3(1).toVar()
  Loop(64, ({ i }: { i: N }) => {
    If(float(i).greaterThanEqual(steps), () => {
      Break()
    })
    const p = ro.add(rd.mul(float(i).add(0.5).mul(dt))).toVar()
    const r = length(p).toVar()
    const mu = dot(sun, p.div(r)).toVar()
    const m = medium(r)
    const sunLight = transmittance(r, mu).mul(sunVisible(p, sun))
    const msUv = toTexels(vec2(mu.mul(0.5).add(0.5), r.sub(air.bottom).div(air.top.sub(air.bottom))), multiScatteringSize)
    const S = m.rayleigh.mul(pR).add(m.mie.mul(pM)).mul(sunLight).add(m.scattering.mul(tMultiScattering.sample(msUv).rgb)).toVar()
    const stepT = exp(m.extinction.negate().mul(dt)).toVar()
    L.addAssign(T.mul(S.sub(S.mul(stepT))).div(m.extinction))
    T.mulAssign(stepT)
  })
  return { L, T }
}

/** Hillaire's sky-view mapping: the horizon's zenith angle and the angle it dips by, seen from height r */
function horizon(r: N) {
  const beta = acos(clamp(sqrt(max(r.mul(r).sub(air.bottom.mul(air.bottom)), 0)).div(r), -1, 1)).toVar()
  return vec2(float(Math.PI).sub(beta), beta)
}

/** rows crowd towards the horizon, columns towards the sun */
function skyViewPass() {
  return lutMaterial(() => {
    const x = fromTexels(uv(), skyViewSize).toVar()
    const h = horizon(air.cameraR).toVar()
    const zenith = float(0).toVar()
    If(x.y.lessThan(0.5), () => {
      const c = float(1).sub(x.y.mul(2))
      zenith.assign(h.x.mul(float(1).sub(c.mul(c))))
    }).Else(() => {
      const c = x.y.mul(2).sub(1)
      zenith.assign(h.x.add(h.y.mul(c).mul(c)))
    })
    const cosAzimuth = float(1).sub(x.x.mul(x.x).mul(2)).toVar() // from the sun
    const sinZenith = sin(zenith).toVar()
    const rd = vec3(cosAzimuth.mul(sinZenith), cos(zenith), sqrt(max(float(1).sub(cosAzimuth.mul(cosAzimuth)), 0)).mul(sinZenith)).toVar()
    const cosSun = air.sunDir.y
    const sun = vec3(sqrt(max(float(1).sub(cosSun.mul(cosSun)), 0)), cosSun, 0).toVar()
    const ro = vec3(0, air.cameraR, 0).toVar()
    const tGround = raySphere(ro, rd, air.bottom).toVar()
    const { L, T } = integrate(ro, rd, select(tGround.greaterThan(0), tGround, raySphere(ro, rd, air.top)), sun, float(30))
    If(tGround.greaterThan(0), () => {
      L.addAssign(T.mul(groundLight(ro.add(rd.mul(tGround)), sun)))
    })
    return vec4(L, 1)
  })
}

/** screen uv (y down, three's) to NDC xy (y up) */
const toNdc = (u: N) => vec2(u.x, float(1).sub(u.y)).mul(2).sub(1)

function aerialPass() {
  return lutMaterial(() => {
    const px = uv().x.mul(AERIAL.slices).toVar()
    const slice = floor(px).toVar()
    const v = air.projInv.mul(vec4(toNdc(vec2(fract(px), uv().y)), 0.5, 1)).toVar() // a point on the ray in front
    const rd = normalize(air.camWorld.mul(vec4(v.xyz.div(v.w), 0)).xyz).toVar()
    const ro = vec3(0, air.cameraR, 0).toVar()
    const t = pow(slice.add(1).div(AERIAL.slices), 2).mul(air.aerialDistance).mul(air.kmPerMetre).toVar()
    const tGround = raySphere(ro, rd, air.bottom).toVar()
    If(tGround.greaterThan(0), () => {
      t.assign(min(t, tGround))
    })
    const { L, T } = integrate(ro, rd, t, air.sunDir, min(slice.add(4), 24))
    return vec4(L.mul(air.sunIlluminance).mul(air.skyLuminance), dot(T, vec3(1 / 3)))
  })
}

/** the light the air scatters in (rgb) and the share of the light it lets through (a), camera to `world` */
export const aerialPerspective = Fn(([world]: [N]) => {
  const { tAerial, uAerialViewProj, uAerialCamera, uAerialDistance } = aerialUniforms
  const SIZE = AERIAL.size
  const SLICES = AERIAL.slices
  const clip = uAerialViewProj.mul(vec4(world, 1)).toVar()
  const ndc = clip.xy.div(clip.w)
  // to the atlas' uv: three's, y down
  const at = select(clip.w.greaterThan(0), clamp(vec2(ndc.x, ndc.y.negate()).mul(0.5).add(0.5), 0, 1), vec2(0.5)).toVar()
  const d = length(world.sub(uAerialCamera)).toVar()
  const u = sqrt(d.div(uAerialDistance)).mul(SLICES).toVar() // slice i lies at u = i + 1
  const xy = clamp(at.mul(SIZE), 0.5, SIZE - 0.5).div(vec2(SIZE * SLICES, SIZE)).toVar()
  const s = clamp(u.sub(1), 0, SLICES - 1).toVar()
  const s0 = floor(s).toVar()
  const near = tAerial.sample(xy.add(vec2(s0.div(SLICES), 0)))
  const far = tAerial.sample(xy.add(vec2(min(s0.add(1), SLICES - 1).div(SLICES), 0)))
  // no air before the first slice
  return mix(vec4(0, 0, 0, 1), mix(near, far, s.sub(s0)), clamp(u, 0, 1))
})

/**
 * The scene's fog node: every material with `fog` (three's default) is hazed by its distance through the air. Three
 * applies it to the material's output, lit and shadowed as it is
 */
export function aerialFog(): Node {
  return Fn(() => {
    const a = aerialPerspective(positionWorld).toVar()
    return vec4(output.rgb.mul(a.a).add(a.rgb), output.a)
  })()
}

/** Sky-view mapping in reverse: the sky's light in direction `rd` (world, unit), per the sun's illuminance and sky brightness */
export const skyRadiance = Fn(([rd]: [N]) => {
  const h = horizon(air.cameraR).toVar()
  const zenith = acos(clamp(rd.y, -1, 1)).toVar()
  const y = select(zenith.lessThan(h.x), float(0.5).mul(float(1).sub(sqrt(float(1).sub(zenith.div(h.x))))), float(0.5).add(float(0.5).mul(sqrt(zenith.sub(h.x).div(h.y)))))
  const usable = length(rd.xz).greaterThan(1e-5).and(length(air.sunDir.xz).greaterThan(1e-5))
  const cosAzimuth = select(usable, dot(normalize(rd.xz), normalize(air.sunDir.xz)), float(1))
  const x = sqrt(clamp(float(0.5).sub(cosAzimuth.mul(0.5)), 0, 1))
  return tSkyView.sample(toTexels(vec2(x, y), skyViewSize)).rgb.mul(air.skyLuminance).mul(air.sunIlluminance)
})

/** Light let through from the camera to space in direction `rd`, 0 where the planet hides it: the sun's and moon's discs */
export const transmittanceFromCamera = Fn(([rd]: [N]) => {
  const ro = vec3(0, air.cameraR, 0)
  return transmittance(air.cameraR, rd.y).mul(select(raySphere(ro, rd, air.bottom).lessThan(0), float(1), float(0)))
})

/** The sun's illuminance above the air, as the sky's shaders get it */
export const sunIlluminanceNode = air.sunIlluminance

function target(width: number, height: number) {
  return new RenderTarget(width, height, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
    generateMipmaps: false,
  })
}

const LUMA = ColorManagement.getLuminanceCoefficients(new Vector3())
export function luminance(c: Color): number {
  return LUMA.x * c.r + LUMA.y * c.g + LUMA.z * c.b
}

/** The transmittance LUT's integral on the CPU: light let through from `height` (km) to space, at zenith cosine mu */
export function transmittanceTo(height: number, mu: number, out = new Color()): Color {
  const r = EARTH.bottom + height
  const top = EARTH.top
  // below the horizon the planet's in the way: what's left is the light grazing it, fading out
  const m = Math.max(mu, -0.2)
  const b = r * m
  const t = -b + Math.sqrt(Math.max(b * b - r * r + top * top, 0))
  const depth = [0, 0, 0]
  const steps = 64
  const dt = t / steps
  const mie = EARTH.mieExtinction * settings.haze
  for (let i = 0; i < steps; i++) {
    const s = (i + 0.5) * dt
    const h = Math.max(Math.hypot(r + s * m, s * Math.sqrt(Math.max(1 - m * m, 0))) - EARTH.bottom, 0)
    const rayleigh = Math.exp(-h / EARTH.rayleighHeight) * settings.rayleigh
    const aerosol = mie * Math.exp(-h / EARTH.mieHeight)
    const ozone = Math.max(0, 1 - Math.abs(h - 25) / 15)
    for (let c = 0; c < 3; c++)
      depth[c]! += (EARTH.rayleigh[c]! * rayleigh + aerosol + EARTH.ozone[c]! * ozone) * dt
  }
  return out.setRGB(Math.exp(-depth[0]!), Math.exp(-depth[1]!), Math.exp(-depth[2]!))
}

const _overhead = new Color()

/** The air's current settings */
export function airSettings(): Readonly<AirSettings> {
  return settings
}

let version = 0

/** Change the air (the Atmosphere prefab): its LUTs are drawn again before they're next used */
export function setAir(changes: Partial<AirSettings>): void {
  Object.assign(settings, changes)
  air.mieScattering.value = EARTH.mieScattering * settings.haze
  air.mieExtinction.value = EARTH.mieExtinction * settings.haze
  air.rayleigh.value.set(...EARTH.rayleigh).multiplyScalar(settings.rayleigh)
  air.albedo.value.set(...settings.groundAlbedo)
  const scale = Math.max(settings.distanceScale, 1e-3)
  air.kmPerMetre.value = scale / 1000
  air.aerialDistance.value = AERIAL.distance / scale
  aerialUniforms.uAerialDistance.value = AERIAL.distance / scale
  version++
}

/**
 * The air's LUTs on the GPU: the transmittance (drawn when the air changes), the sky view and the aerial perspective (each
 * frame, by whoever needs them). One per game, made by the first prefab that needs it
 */
export class AirLuts {
  private transmittanceTarget = target(TRANSMITTANCE.width, TRANSMITTANCE.height)
  private multiScatteringTarget = target(MULTI_SCATTERING, MULTI_SCATTERING)
  private skyViewTarget = target(SKY_VIEW.width, SKY_VIEW.height)
  private aerialTarget = target(AERIAL.size * AERIAL.slices, AERIAL.size)
  private transmittanceMaterial = transmittancePass()
  private multiScatteringMaterial = multiScatteringPass()
  private skyViewMaterial = skyViewPass()
  private aerialMaterial = aerialPass()
  private drawnVersion = -1
  private cameraPosition = new Vector3()

  constructor(private renderer: WebGPURenderer) {
    tTransmittance.value = this.transmittanceTarget.texture
    tMultiScattering.value = this.multiScatteringTarget.texture
    tSkyView.value = this.skyViewTarget.texture
    aerialUniforms.tAerial.value = this.aerialTarget.texture
  }

  /**
   * The sun for this frame: `direction` towards it, `intensity` the direct light it gives at the ground when overhead,
   * `skyLuminance` the sky's brightness against it
   */
  setSun(direction: Vector3, intensity: number, skyLuminance: number): void {
    air.sunDir.value.copy(direction).normalize()
    const overhead = luminance(transmittanceTo(0, 1, _overhead))
    air.sunIlluminance.value.setScalar(intensity / Math.max(overhead, 1e-6))
    air.skyLuminance.value = skyLuminance
  }

  /** The camera's place in the air, and the transmittance LUT if the air changed */
  setCamera(camera: Camera): void {
    if (this.drawnVersion !== version) {
      this.drawnVersion = version
      // in this order: the multiple scattering reads the transmittance
      drawQuad(this.renderer, this.transmittanceMaterial, this.transmittanceTarget)
      drawQuad(this.renderer, this.multiScatteringMaterial, this.multiScatteringTarget)
    }
    this.cameraPosition.setFromMatrixPosition(camera.matrixWorld)
    air.cameraR.value = EARTH.bottom + Math.max(this.cameraPosition.y - settings.groundLevel, 1) / 1000
    air.projInv.value.copy((camera as PerspectiveCamera).projectionMatrixInverse)
    air.camWorld.value.copy(camera.matrixWorld)
  }

  drawSkyView(): void {
    drawQuad(this.renderer, this.skyViewMaterial, this.skyViewTarget)
  }

  drawAerial(camera: Camera): void {
    aerialUniforms.uAerialViewProj.value.multiplyMatrices((camera as PerspectiveCamera).projectionMatrix, camera.matrixWorldInverse)
    aerialUniforms.uAerialCamera.value.copy(this.cameraPosition)
    drawQuad(this.renderer, this.aerialMaterial, this.aerialTarget)
  }

  dispose(): void {
    for (const t of [
      this.transmittanceTarget,
      this.multiScatteringTarget,
      this.skyViewTarget,
      this.aerialTarget,
    ])
      t.dispose()
    for (const m of [
      this.transmittanceMaterial,
      this.multiScatteringMaterial,
      this.skyViewMaterial,
      this.aerialMaterial,
    ])
      m.dispose()
    this.drawnVersion = -1
  }
}
