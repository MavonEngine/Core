import type { Node } from 'three/webgpu'
import type Water from './Water'
import * as tsl from 'three/tsl'
import { Color } from 'three/webgpu'
import Game from '../../Game'
import { skyState } from '../Sky/skyState'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const {
  convertToTexture,
  cos,
  exp,
  float,
  Fn,
  length,
  mix,
  perspectiveDepthToViewZ,
  screenUV,
  sin,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} = tsl as any
type N = any

/*
 * Under water: while the camera is below a Water's surface, the picture is blurred and wavers, and everything fades
 * into the water's colour the further away it is, darker the deeper the camera. A post effect, in the renderer's chain
 * only while it's needed.
 */

const EFFECT = 'underwater'

const u = {
  time: uniform(0),
  /** The water's own colour, lit as it is down here */
  color: uniform(new Color()),
  /** Metres to where most of what's behind is lost in the water's colour */
  visibility: uniform(6),
  /** The game camera's, for the scene's depth */
  near: uniform(0.1),
  far: uniform(1000),
}

/** Taps of the blur, on two rings, as screen fractions of its radius */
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
/** The blur's radius (screen fraction) */
const BLUR = 0.006

function underwaterEffect(input: Node<'vec4'>): Node<'vec4'> {
  const renderer = Game.instance().renderer
  const reversed = renderer.instance.reversedDepthBuffer
  const depthTexture = texture(renderer.scenePass.getTexture('depth'))
  const picture = convertToTexture(input)
  return Fn(() => {
    // Wavering, as through moving water
    const t = u.time
    const at = screenUV.add(vec2(sin(screenUV.y.mul(28).add(t.mul(1.7))), cos(screenUV.x.mul(23).add(t.mul(1.3)))).mul(0.0025)).toVar()

    const sum = picture.sample(at).rgb.toVar()
    for (const [x, y] of TAPS)
      sum.addAssign(picture.sample(at.add(vec2(x, y).mul(BLUR))).rgb)
    const blurred = sum.div(TAPS.length + 1)

    // How far away the scene is there: the further, the more of the water's colour
    const raw = depthTexture.sample(at).r
    const depth = reversed
      ? float(1).sub(raw)
      : raw
    const distance = perspectiveDepthToViewZ(depth, u.near, u.far).negate()
    const fog = float(1).sub(exp(distance.negate().div(u.visibility))).toVar()
    // Red goes first in water, blue last
    const absorbed = blurred.mul(exp(vec3(0.5, 0.18, 0.1).mul(distance).negate().div(u.visibility)))
    const color = mix(absorbed, u.color, fog)

    // Darker towards the edges
    const vignette = float(1).sub(smoothstep(0.35, 0.85, length(screenUV.sub(0.5))).mul(0.45))
    return vec4(color.mul(vignette), 1)
  })() as N
}

const waters = new Set<Water>()
let installed = false
let listening = false

/** The water the camera is under, if any */
function waterOverCamera(): { water: Water, depth: number } | undefined {
  const camera = Game.instance().camera.worldPosition
  for (const water of waters) {
    const surface = water.heightAt(camera.x, camera.z)
    if (surface !== undefined && camera.y < surface - 0.02)
      return { water, depth: surface - camera.y }
  }
  return undefined
}

function frame(delta: number) {
  const under = waterOverCamera()
  const renderer = Game.instance().renderer
  if (!under) {
    if (installed) {
      renderer.removeEffect(EFFECT)
      installed = false
    }
    return
  }
  const camera = Game.instance().camera.instance
  u.time.value += delta
  u.near.value = camera.near
  u.far.value = camera.far
  const { water, depth } = under
  u.visibility.value = Math.max(water.props.clarity * 2.5, 0.5)
  // Lit like the water above: by the day (with a Sun) and less the deeper down
  const daylight = skyState.clock
    ? Math.max(skyState.daylight, 0.04)
    : 1
  u.color.value.copy(water.uniforms.shallowColor.value).lerp(water.uniforms.deepColor.value, Math.min(depth / (water.props.clarity * 4), 1)).multiplyScalar(0.7 * daylight * Math.exp(-depth / (water.props.clarity * 6)))
  if (!installed) {
    renderer.addEffect(EFFECT, underwaterEffect)
    installed = true
  }
}

const onFrame = (delta: number) => frame(delta)

/** A Water the camera may go under: watched every frame while there is one */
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
    if (installed) {
      Game.instance().renderer.removeEffect(EFFECT)
      installed = false
    }
  }
}
