import * as tsl from 'three/tsl'
import { HalfFloatType, LinearFilter, RenderTarget, Vector2 } from 'three/webgpu'
import Game from '../../Game'
import { drawQuad, quadMaterial } from './quad'
import { skyState } from './skyState'
import { LATTICE_SHIFT, WIND_FIELD } from './windField'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const { clamp, cos, float, floor, Fn, int, mix, select, sin, texture, uint, uniform, uv, vec2, vec3, vec4 } = tsl as any
type N = any

/** What the shaders need of the wind field, copied from skyState each frame (Grass) */
export function createWindFieldUniforms() {
  return {
    /** skyState.windOffset's x and z */
    drift: uniform(new Vector2()),
    /** skyState.windClock */
    time: uniform(0),
    gustiness: uniform(0),
    /** degrees */
    veer: uniform(0),
  }
}

export type WindFieldUniforms = ReturnType<typeof createWindFieldUniforms>

/** latticeHash (windField.ts) in the shaders: integer maths, so the same on every GPU and the CPU */
function latticeHash(ix: N, iy: N, iz: N) {
  const h = ix.mul(uint(0x8DA6B343)).bitXor(iy.mul(uint(0xD8163841))).bitXor(iz.mul(uint(0xCB1AB31F))).toVar()
  h.assign(h.bitXor(h.shiftRight(uint(16))).mul(uint(0x7FEB352D)))
  h.assign(h.bitXor(h.shiftRight(uint(15))).mul(uint(0x846CA68B)))
  return h.bitXor(h.shiftRight(uint(16)))
}

const fade = (t: N) => t.mul(t).mul(t).mul(t.mul(t.mul(6).sub(15)).add(10))

/** perlin3 (windField.ts) in the shaders */
const gradientNoise3 = Fn(([p]: [N]) => {
  const cell = floor(p).toVar()
  const f = p.sub(cell).toVar()
  const base = vec3(int(cell.x).add(LATTICE_SHIFT), int(cell.y).add(LATTICE_SHIFT), int(cell.z).add(LATTICE_SHIFT))
  const corner = (dx: number, dy: number, dz: number) => {
    const h = latticeHash(uint(int(base.x).add(dx)), uint(int(base.y).add(dy)), uint(int(base.z).add(dz))).toVar()
    const sign = (bit: number) => select(h.bitAnd(uint(bit)).equal(uint(0)), float(-1), float(1))
    return sign(1).mul(f.x.sub(dx)).add(sign(2).mul(f.y.sub(dy))).add(sign(4).mul(f.z.sub(dz)))
  }
  const u = fade(f.x)
  const v = fade(f.y)
  const w = fade(f.z)
  const x00 = mix(corner(0, 0, 0), corner(1, 0, 0), u)
  const x10 = mix(corner(0, 1, 0), corner(1, 1, 0), u)
  const x01 = mix(corner(0, 0, 1), corner(1, 0, 1), u)
  const x11 = mix(corner(0, 1, 1), corner(1, 1, 1), u)
  return mix(mix(x00, x10, v), mix(x01, x11, v), w).mul(0.7)
})

function fbm(px: N, pz: N, t: N, seed: number) {
  const weight = WIND_FIELD.octaves.reduce((sum, [, w]) => sum + w, 0)
  let sum: N = float(0)
  for (const [frequency, w] of WIND_FIELD.octaves)
    sum = sum.add(gradientNoise3(vec3(px.mul(frequency).add(seed), pz.mul(frequency).sub(seed), t.add(seed * 1.7))).mul(w))
  return sum.div(weight)
}

/**
 * The wind's velocity (x, z) at world `xz`: `velocity` (the Wind's) scaled and turned by the field, as windFieldAt
 * (windField.ts) has it on the CPU
 */
export function windFieldNode(u: WindFieldUniforms, xz: N, velocity: N): N {
  const px = xz.x.add(u.drift.x.mul(WIND_FIELD.travel)).div(WIND_FIELD.size)
  const pz = xz.y.add(u.drift.y.mul(WIND_FIELD.travel)).div(WIND_FIELD.size)
  const t = u.time.mul(WIND_FIELD.evolve)
  const strength = clamp(float(1).add(u.gustiness.mul(1.6).mul(fbm(px, pz, t, 0))), 0.1, 2.2)
  const turn = u.veer.mul((Math.PI / 180) * WIND_FIELD.turn).mul(fbm(px, pz, t, 31.7))
  const c = cos(turn)
  const s = sin(turn)
  return vec2(velocity.x.mul(c).sub(velocity.y.mul(s)), velocity.x.mul(s).add(velocity.y.mul(c))).mul(strength)
}

/** Texels a side of the wind texture, and the metres it covers around the camera */
const TEXTURE_SIZE = 128
const TEXTURE_EXTENT = 200

/**
 * The wind field drawn into a small texture around the camera once a frame: what has the field at many points (every
 * grass blade) reads it there, one lookup, rather than working out layers of noise for each. Velocity x and z (m/s).
 * Shared: `windFieldTexture()`
 */
export class WindFieldTexture {
  readonly target = new RenderTarget(TEXTURE_SIZE, TEXTURE_SIZE, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
    generateMipmaps: false,
  })

  readonly field = createWindFieldUniforms()
  /** The Wind's velocity (x, z) the field scales and turns */
  readonly velocity = uniform(new Vector2())
  /** World x, z of the texture's corner, and the metres it covers */
  readonly origin = uniform(new Vector2())
  readonly extent = uniform(TEXTURE_EXTENT)
  private material = quadMaterial(() => {
    const xz = this.origin.add(uv().mul(this.extent))
    return vec4(windFieldNode(this.field, xz, this.velocity), 0, 1)
  })

  private drawnFrame = -1
  private textureNode = texture(this.target.texture)

  /** Draw it for this frame around `center` (once a frame, however many ask) */
  update(renderer: Parameters<typeof drawQuad>[0], frame: number, center: { x: number, z: number }): void {
    if (frame === this.drawnFrame)
      return
    this.drawnFrame = frame
    const f = this.field
    f.drift.value.set(skyState.windOffset.x, skyState.windOffset.z)
    f.time.value = skyState.windClock
    f.gustiness.value = skyState.wind?.gustiness ?? 0
    f.veer.value = skyState.wind?.veer ?? 0
    this.velocity.value.set(skyState.windVelocity.x, skyState.windVelocity.z)
    // Moved in whole texels, so the field doesn't swim as the camera moves
    const texel = TEXTURE_EXTENT / TEXTURE_SIZE
    this.origin.value.set(Math.round(center.x / texel) * texel - TEXTURE_EXTENT / 2, Math.round(center.z / texel) * texel - TEXTURE_EXTENT / 2)
    drawQuad(renderer, this.material, this.target)
  }

  /**
   * The wind (x, z) at world `xz`, as a node: from the texture where it covers, the Wind's velocity scaled by `scale`
   * (e.g. an eased version of it) relative to the texture's elsewhere. Read in vertex shaders too (level 0)
   */
  sample(xz: N): N {
    const at = xz.sub(this.origin).div(this.extent).toVar()
    const inside = at.x.greaterThan(0).and(at.y.greaterThan(0)).and(at.x.lessThan(1)).and(at.y.lessThan(1))
    return select(inside, this.textureNode.sample(at).level(float(0)).xy, this.velocity)
  }

  dispose(): void {
    this.target.dispose()
    this.material.dispose()
  }
}

let shared: WindFieldTexture | undefined

/** The game's wind texture, made the first time it's asked for */
export function windFieldTexture(): WindFieldTexture {
  shared ??= new WindFieldTexture()
  return shared
}

/**
 * The wind field at world `xz` as a heatmap colour, for debugging: how strong it is there against the Wind's own
 * (blue at half of it or less, green as the Wind, yellow to red at 1.5 times it or more), with faint streaks moving
 * along its direction
 */
export function windHeatmap(xz: N, time: N): N {
  const wind = windFieldTexture()
  const local = wind.sample(xz).toVar()
  const mean = wind.velocity.length().max(0.01)
  const strength = local.length().div(mean).toVar()
  // Half the Wind's or less → blue, as the Wind → green, half as much again or more → red
  const t = clamp(strength.sub(0.5), 0, 1).toVar()
  const color = mix(mix(vec3(0.1, 0.25, 1), vec3(0.1, 0.9, 0.3), clamp(t.mul(2), 0, 1)), vec3(1, 0.15, 0.05), clamp(t.mul(2).sub(1), 0, 1)).toVar()
  // Streaks along the wind, moving with it
  const dir = local.div(local.length().max(0.01))
  const along = xz.x.mul(dir.x).add(xz.y.mul(dir.y))
  const across = xz.x.mul(dir.y.negate()).add(xz.y.mul(dir.x))
  const streak = float(1).sub(clamp(sin(across.mul(1.3)).abs().mul(8), 0, 1)).mul(sin(along.mul(0.4).sub(time.mul(local.length().mul(0.4)))).max(0))
  return color.mul(float(0.8).add(streak.mul(0.6)))
}

let users = 0
function drawEachFrame() {
  const game = Game.instance()
  windFieldTexture().update(game.renderer.instance, game.renderer.frames, game.camera.worldPosition)
}

/**
 * Keep the wind texture drawn every frame while something reads it (grass, swaying vegetation, the Wind's debug view).
 * Returns the release
 */
export function retainWindField(): () => void {
  if (users++ === 0)
    Game.instance().on('beforeRender', drawEachFrame)
  let released = false
  return () => {
    if (released)
      return
    released = true
    if (--users === 0)
      Game.instance().off('beforeRender', drawEachFrame)
  }
}
