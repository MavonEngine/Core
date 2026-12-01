import type { Node } from 'three/webgpu'
import { float, mod, sin, uniform, vec3, vec4 } from 'three/tsl'
import { PointsNodeMaterial, Vector3 } from 'three/webgpu'
import Emitter from '../System/Emitter'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import { focalScale, softDisc } from '../System/particleShapes'

/** The box the flakes fall through around the emitter (m): this wide and deep, and this high */
const AREA = 24
const HEIGHT = 14
/** How fast they fall (m/s) */
const FALL_SPEED = 1.1
/** How far they sway from side to side (m) */
const SWAY = 0.35

/**
 * Snowflakes falling through a box around the emitter, swaying as they go and blown by the wind. Worked out on the
 * GPU from the time, like Rain: each flake starts somewhere in the box and wraps back to the top once below it
 */
export class SnowEmitter extends Emitter {
  readonly uniforms = {
    uTime: uniform(0),
    /** 1 snowing, 0 gone: the flakes don't decay, so stopping fades them out */
    uFade: uniform(1),
    /** The wind (m/s) in the emitter's space, see windVelocity() */
    uWind: uniform(new Vector3()),
  }

  constructor(position: Vector3) {
    super(position, new PointsNodeMaterial({
      transparent: true,
      depthWrite: false,
      sizeAttenuation: true,
    }), 1500, 20)

    for (let i = 0; i < this.maxParticles; i++) {
      const i3 = i * 3
      this.positions[i3] = (Math.random() - 0.5) * AREA
      this.positions[i3 + 1] = Math.random() * HEIGHT
      this.positions[i3 + 2] = (Math.random() - 0.5) * AREA
      // The flakes' sizes (m across), some bigger than others
      this.scales[i] = 0.04 + Math.random() * 0.05
    }

    const start = this.positionNode
    const time = this.uniforms.uTime
    const y = mod(start.y.sub(time.mul(FALL_SPEED)), HEIGHT)
    // How long it has been falling since it was last at the top: how far the wind has taken it
    const falling = float(HEIGHT).sub(y).div(FALL_SPEED)
    const blown = this.uniforms.uWind.mul(falling) as unknown as Node<'vec3'>
    // Each flake sways at its own pace, from where it started
    const phase = start.x.mul(1.7).add(start.z.mul(2.3))
    const swayX = sin(time.mul(0.9).add(phase)).mul(SWAY)
    const swayZ = sin(time.mul(0.7).add(phase.mul(1.3))).mul(SWAY)
    this.material.positionNode = vec3(start.x.add(blown.x).add(swayX), y, start.z.add(blown.z).add(swayZ))
    this.material.sizeNode = this.scaleNode.mul(focalScale)
    this.material.colorNode = vec4(1, 1, 1, softDisc(0.3).mul(this.uniforms.uFade).mul(0.9))
  }

  get alive(): boolean {
    return this.uniforms.uFade.value > 0
  }

  clear(): void {
    this.uniforms.uFade.value = 0
  }

  update(delta: number): void {
    this.uniforms.uTime.value += delta
    this.windVelocity(this.uniforms.uWind.value)
    // In or out over two seconds
    const fade = this.uniforms.uFade.value + (this.emitting
      ? delta
      : -delta) / 2
    this.uniforms.uFade.value = Math.min(1, Math.max(0, fade))
  }
}

const preview = {
  cameraPosition: [0, 4, 12] as [number, number, number],
  cameraTarget: [0, 4, 0] as [number, number, number],
}

registerParticle('Snow', {
  preview,
  spawn: position => new Snow(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><g stroke="#dbe9ff" stroke-width="3" stroke-linecap="round"><path d="M32 10 V54"/><path d="M13 21 L51 43"/><path d="M13 43 L51 21"/><path d="M26 13 L32 19 L38 13"/><path d="M26 51 L32 45 L38 51"/></g><circle cx="32" cy="32" r="4" fill="#ffffff"/></svg>`,
})

/** Snow falling around where it is placed, swaying and blown by the wind */
export default class Snow extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new SnowEmitter(position))
  }
}
