import type { Node } from 'three/webgpu'
import type Water from './Water'
import * as tsl from 'three/tsl'
import { Color, Matrix4, Vector3, Vector4 } from 'three/webgpu'
import Game from '../../Game'
import { valueNoise2D } from '../../Shaders/Nodes/noise'
import { skyState } from '../Sky/skyState'
import { WAVE_COUNT } from './waterMaterial'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const {
  abs,
  convertToTexture,
  cos,
  dot,
  exp,
  float,
  clamp,
  Fn,
  getViewPosition,
  length,
  max,
  min,
  mix,
  normalize,
  perspectiveDepthToViewZ,
  pow,
  screenUV,
  select,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} = tsl as any
type N = any

/*
 * The camera and the water: what a camera sees going into water and coming out of it, as a post effect in the
 * renderer's chain only while the camera is at or under a Water's surface, or its lens is still wet.
 *
 *   - the waterline across the lens: each pixel's spot on the lens (LENS m in front of the camera, like a dome port)
 *     is above or below the waves there, the same waves the water is drawn with, so the line rolls with them. Water
 *     clings to the lens along it (a meniscus): the picture is bent and stretched there, dark on the line's underside,
 *     with a bright rim where it catches the light
 *   - below the line: blurred, wavering, fading into the water's colour with distance (red first), darker the deeper
 *   - coming out: a sheet of water covers the lens and drains down it, unevenly, in fingers; it bends and softens what's
 *     seen through it, with a meniscus along its edge. Where it has drained, the water beads into drops of all sizes:
 *     each a little ball lens (the scene in it upside down and shrunk, a dark rim, a highlight), the big ones running
 *     down, all of them drying off one by one
 */

const EFFECT = 'underwater'
/** How far in front of the camera the lens is (m): a dome port's radius */
const LENS = 0.25
/** How far up and down the lens water clings to it at the waterline (m) */
const MENISCUS = 0.007
/** Screen heights a second the sheet of water drains down the lens */
const DRAIN_SPEED = 0.85
/**
 * How far under (or over) the water the camera must go (m) for its lens to count as in (or out of) it: at the surface it
 * goes in and out with every wave, which shouldn't wet the lens again each time
 */
const IN_OUT = 0.08
/** Seconds until the last drop has dried */
const DRY_TIME = 12

const u = {
  time: uniform(0),
  /** The water's own colour, lit as it is down here */
  color: uniform(new Color()),
  /** Metres to where most of what's behind is lost in the water's colour */
  visibility: uniform(6),
  /** How bright the light is that drops and the meniscus catch */
  light: uniform(1),
  /** The game camera's, for the scene's depth and each pixel's spot on the lens */
  near: uniform(0.1),
  far: uniform(1000),
  camPos: uniform(new Vector3()),
  camWorld: uniform(new Matrix4()),
  projInv: uniform(new Matrix4()),
  aspect: uniform(1),
  /** The water's surface: its calm level, its waves as the water has them now */
  level: uniform(0),
  waves: Array.from({ length: WAVE_COUNT }, () => uniform(new Vector4())),
  phases: Array.from({ length: WAVE_COUNT }, () => uniform(0)),
  /** Seconds since the lens came out of the water (large: dry) */
  sinceOut: uniform(1e3),
}

/** The surface's height at world (x, z): the waves and small ripples on them */
function surfaceAt(xz: N) {
  const h = u.level.toVar()
  u.waves.forEach((wave, i) => {
    h.addAssign(wave.z.mul(sin(wave.w.mul(dot(wave.xy, xz)).sub(u.phases[i]))))
  })
  return h.add(valueNoise2D(xz.mul(2.5).add(u.time.mul(0.5))).sub(0.5).mul(0.003))
}

/**
 * How much water is left on the lens at `p` (screen heights; x scaled by the aspect), 0 – 1: beads of every shape (noise
 * at two scales, warped so they don't come out round), and runs where drips went down the lens, long and narrow, in
 * some columns, sliding down for a few seconds. Where this is over the drying threshold there's water; the further
 * over, the thicker
 */
function wetness(p: N) {
  const warp = vec2(valueNoise2D(p.mul(5).add(3.1)), valueNoise2D(p.mul(5).add(8.7))).sub(0.5).mul(0.09)
  const q = p.add(warp)
  const beads = valueNoise2D(q.mul(13)).mul(0.62).add(valueNoise2D(q.mul(29).add(5.3)).mul(0.38))
  const slid = min(u.sinceOut, 4).mul(0.3)
  const runs = valueNoise2D(vec2(p.x.mul(46), p.y.mul(2.4).sub(slid)))
  const runColumns = smoothstep(0.7, 0.88, valueNoise2D(vec2(p.x.mul(46), 0.5)))
  return max(beads, runs.mul(runColumns).mul(1.06))
}

/** Taps of the underwater blur, on two rings, as fractions of its radius */
const TAPS: [number, number][] = []
for (const [ring, count] of [
  [0.5, 6],
  [1, 10],
] as const) {
  for (let i = 0; i < count; i++) {
    const a = (i + ring) / count * Math.PI * 2
    TAPS.push([Math.cos(a) * ring, Math.sin(a) * ring])
  }
}

function lensEffect(input: Node<'vec4'>): Node<'vec4'> {
  const renderer = Game.instance().renderer
  const reversed = renderer.instance.reversedDepthBuffer
  const depthTexture = texture(renderer.scenePass.getTexture('depth'))
  const picture = convertToTexture(input)
  return Fn(() => {
    const uv0 = screenUV.toVar()
    const t = u.time

    // Where this pixel's spot on the lens is, and how far above the water there (m)
    const view = getViewPosition(uv0, float(reversed ? 1 : 0), u.projInv)
    const ray = normalize(u.camWorld.mul(vec4(view, 0)).xyz)
    const lens = u.camPos.add(ray.mul(LENS)).toVar()
    const above = lens.y.sub(surfaceAt(lens.xz)).toVar()
    const under = float(1).sub(smoothstep(-0.0006, 0.0006, above)).toVar()
    // The meniscus: the picture pulled towards the line and stretched, within MENISCUS of it
    const cling = float(1).sub(smoothstep(0, MENISCUS, abs(above))).toVar()
    const pull = vec2(0, select(above.greaterThan(0), float(1), float(-1)).mul(cling.mul(cling)).mul(0.018))

    // ---- Above the line: the sheet of water draining off, and the drops it leaves
    const since = u.sinceOut
    const x = uv0.x.mul(u.aspect)
    // The sheet's top edge: down the lens, unevenly, the fingers growing as it drains
    const fingers = valueNoise2D(vec2(x.mul(7), 0.37)).sub(0.5).mul(0.3).add(valueNoise2D(vec2(x.mul(13), 1.9)).sub(0.5).mul(0.06))
    const front = since.mul(DRAIN_SPEED).sub(0.12).add(fingers.mul(min(since.mul(1.5), 1))).toVar()
    const sheet = smoothstep(front, front.add(0.025), uv0.y).mul(step(since, 3)).toVar()
    // Its thickness rippling, bending what's seen through it
    const thick = (p: N) => valueNoise2D(vec2(p.x.mul(6), p.y.mul(3.5).sub(since.mul(1.6))))
    const e = 0.01
    const slope = vec2(thick(vec2(x.add(e), uv0.y)).sub(thick(vec2(x, uv0.y))), thick(vec2(x, uv0.y.add(e))).sub(thick(vec2(x, uv0.y)))).div(e)
    const sheetBend = slope.mul(0.006).mul(sheet)
    // The sheet's edge, where it's thickest
    const edge = exp(abs(uv0.y.sub(front)).mul(-60)).mul(step(since, 3)).toVar()

    // Water left where the sheet has gone: beads and runs, shrinking and breaking up as they dry
    const drained = float(1).sub(sheet).mul(step(uv0.y, front.add(0.02)).max(step(3, since)))
    const p = vec2(x, uv0.y)
    const threshold = mix(0.55, 1.02, smoothstep(0.3, DRY_TIME, since)).toVar()
    const w0 = wetness(p).toVar()
    const de = 0.0025
    const grad = vec2(wetness(p.add(vec2(de, 0))).sub(w0), wetness(p.add(vec2(0, de))).sub(w0)).div(de).toVar()
    const wet = smoothstep(threshold, threshold.add(0.025), w0).mul(drained).mul(float(1).sub(under)).mul(step(since, DRY_TIME)).toVar()
    const thickness = clamp(w0.sub(threshold).div(0.12), 0, 1)
    // Each patch bends the picture by its surface's slope: a lens of its own shape
    const wetBend = grad.negate().mul(0.008).mul(vec2(u.aspect.reciprocal(), 1)).mul(wet)

    const at = uv0.add(sheetBend).add(wetBend).add(pull).toVar()
    const soft = sheet.max(wet).mul(0.003)
    const seen = picture.sample(at).rgb.mul(2).add(picture.sample(at.add(vec2(soft, 0))).rgb).add(picture.sample(at.sub(vec2(soft, 0))).rgb).add(picture.sample(at.add(vec2(0, soft))).rgb).add(picture.sample(at.sub(vec2(0, soft))).rgb).div(6).toVar()
    // Darker where a patch thins to its edge (the light bent away there), a highlight where its surface faces the light
    seen.mulAssign(float(1).sub(wet.mul(float(1).sub(smoothstep(0, 0.35, thickness))).mul(0.3)))
    const n = normalize(vec3(grad.mul(-0.05), 1))
    const glint = pow(max(dot(n, normalize(vec3(-0.3, -0.5, 0.8))), 0), 60).mul(wet)
    seen.addAssign(vec3(glint.mul(0.5).mul(u.light)))
    // The sheet dims the picture a little, its edge more, with a thin bright line on it
    seen.mulAssign(float(1).sub(sheet.mul(0.08)).sub(edge.mul(0.18)))
    seen.addAssign(vec3(exp(abs(uv0.y.sub(front).add(0.006)).mul(-220)).mul(step(since, 3)).mul(0.12).mul(u.light)))

    // ---- Below the line: blurred, wavering, fading into the water's colour
    const wobble = vec2(sin(uv0.y.mul(28).add(t.mul(1.7))), cos(uv0.x.mul(23).add(t.mul(1.3)))).mul(0.0025)
    const atUnder = uv0.add(wobble).add(pull).toVar()
    const sum = picture.sample(atUnder).rgb.toVar()
    for (const [tx, ty] of TAPS)
      sum.addAssign(picture.sample(atUnder.add(vec2(tx, ty).mul(0.006))).rgb)
    const blurred = sum.div(TAPS.length + 1)
    const raw = depthTexture.sample(atUnder).r
    const depth = reversed
      ? float(1).sub(raw)
      : raw
    const distance = perspectiveDepthToViewZ(depth, u.near, u.far).negate()
    const fog = float(1).sub(exp(distance.negate().div(u.visibility)))
    // Red goes first in water, blue last
    // Less light down here than above: what's seen is dimmer, and more so the further it is
    const absorbed = blurred.mul(exp(vec3(0.5, 0.18, 0.1).mul(distance).negate().div(u.visibility))).mul(0.6)
    const vignette = float(1).sub(smoothstep(0.35, 0.85, length(uv0.sub(0.5))).mul(0.45))
    const underwater = mix(absorbed, u.color, fog).mul(vignette)

    const color = mix(seen, underwater, under).toVar()
    // The meniscus: dark along the line's underside, a bright rim just above it
    const dark = exp(abs(above.add(MENISCUS * 0.35)).mul(-1 / (MENISCUS * 0.3)))
    const rim = exp(abs(above.sub(MENISCUS * 0.12)).mul(-1 / (MENISCUS * 0.1)))
    color.mulAssign(float(1).sub(dark.mul(0.65)))
    color.addAssign(vec3(rim.mul(0.6).mul(u.light)))
    return vec4(color, 1)
  })() as N
}

const waters = new Set<Water>()
let installed = false
let listening = false
let wasUnder = false
const _p = new Vector3()

/** The water whose surface the camera's lens is near or under, and how far under the camera is (negative above) */
function waterAtCamera(): { water: Water, depth: number } | undefined {
  const camera = Game.instance().camera.worldPosition
  for (const water of waters) {
    const surface = water.heightAt(camera.x, camera.z)
    if (surface === undefined)
      continue
    const reach = LENS + water.props.waveHeight * 2 + 0.1
    if (camera.y < surface + reach)
      return { water, depth: surface - camera.y }
  }
  return undefined
}

function frame(delta: number) {
  const renderer = Game.instance().renderer
  const at = waterAtCamera()
  u.time.value += delta
  u.sinceOut.value += delta

  // Out of the water: the lens is wet from then on, drying
  const depth = at?.depth ?? -Infinity
  if (!wasUnder && depth > IN_OUT) {
    wasUnder = true
  }
  else if (wasUnder && depth < -IN_OUT) {
    wasUnder = false
    u.sinceOut.value = 0
  }

  const needed = !!at || u.sinceOut.value < DRY_TIME
  if (!needed) {
    if (installed) {
      renderer.removeEffect(EFFECT)
      installed = false
    }
    return
  }

  const camera = Game.instance().camera.instance
  camera.updateMatrixWorld()
  u.near.value = camera.near
  u.far.value = camera.far
  u.camPos.value.copy(camera.getWorldPosition(_p))
  u.camWorld.value.copy(camera.matrixWorld)
  u.projInv.value.copy(camera.projectionMatrixInverse)
  u.aspect.value = camera.aspect
  const daylight = skyState.clock
    ? Math.max(skyState.daylight, 0.04)
    : 1
  u.light.value = daylight

  if (at) {
    const { water, depth } = at
    u.level.value = water.level
    water.uniforms.waves.forEach((wave, i) => u.waves[i]!.value.copy(wave.value))
    water.uniforms.phases.forEach((phase, i) => {
      u.phases[i]!.value = phase.value
    })
    const down = Math.max(depth, 0)
    u.visibility.value = Math.max(water.props.clarity * 2.5, 0.5)
    // Lit like the water above: by the day (with a Sun) and less the deeper down
    u.color.value.copy(water.uniforms.shallowColor.value).lerp(water.uniforms.deepColor.value, Math.min(0.55 + down / (water.props.clarity * 3), 1)).multiplyScalar(0.32 * daylight * Math.exp(-down / (water.props.clarity * 4)))
  }
  else {
    // Away from the water, drying: no line on the lens
    u.level.value = -1e6
  }

  if (!installed) {
    renderer.addEffect(EFFECT, lensEffect)
    installed = true
  }
}

const onFrame = (delta: number) => frame(delta)

/** Wet the lens as if it had just come out of water: e.g. for a splash */
export function wetLens(): void {
  u.sinceOut.value = 0
}

/** A Water the camera may go into: watched every frame while there is one */
export function watchUnderwater(water: Water): () => void {
  waters.add(water)
  if (!listening) {
    Game.instance().on('beforeRender', onFrame)
    listening = true
  }
  return () => {
    waters.delete(water)
    if (waters.size)
      return
    Game.instance().off('beforeRender', onFrame)
    listening = false
    wasUnder = false
    u.sinceOut.value = 1e3
    if (installed) {
      Game.instance().renderer.removeEffect(EFFECT)
      installed = false
    }
  }
}
