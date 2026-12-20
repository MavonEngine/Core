import type { Vector3 } from 'three/webgpu'
import type { PooledParticle } from '../System/PooledEmitter'
import { NormalBlending } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter from '../System/PooledEmitter'

/** The area the flakes come down over around the emitter (m across), and how high above it they start */
const AREA = 40
const HEIGHT = 14
/** How fast they fall (m/s): the drag holds them to it */
const FALL_SPEED = 1.1
const GRAVITY = 2
/** How hard they sway from side to side */
const SWAY = 0.7
/** New flakes a second: as many to the square metre as ever, over the bigger area */
const RATE = 190

/**
 * Snowflakes falling over an area around the emitter, swaying and blown by the wind, that settle where they land and
 * melt away after a while. They land on the effect's own ground, or with its collider on on whatever is in the scene
 * (terrain, primitives, scatter)
 */
export class SnowEmitter extends PooledEmitter {
  /** The sky starts full rather than empty: the first update lets out a whole fall's worth at every height */
  private filled = false
  private filling = false

  constructor(position: Vector3) {
    super(position, {
      // Falling (RATE × ~13 s) and lying (RATE × ~11 s)
      maxParticles: 5000,
      rate: RATE,
      // Long enough to come down from the top: it lies a while (`restFor`) once it has
      lifetime: [40, 40],
      size: [0.08, 0.08],
      sizeVariation: 0.5,
      color: [0xFFFFFF, 0xF4F8FF],
      opacity: 0.9,
      fadeIn: 0.02,
      fadeOut: 0.15,
      gravity: GRAVITY,
      drag: GRAVITY / FALL_SPEED,
      stick: true,
      restFor: [8, 15],
      windInfluence: 1,
      blending: NormalBlending,
      hardness: 0.3,
    })
  }

  protected spawn(particle: PooledParticle): void {
    const height = this.filling
      ? Math.random() * HEIGHT
      : HEIGHT
    // Upwind by as far as the wind takes it on the way down, so it comes down over the area
    const falling = height / FALL_SPEED
    particle.position.set(
      (Math.random() - 0.5) * AREA - this.wind.x * falling,
      height,
      (Math.random() - 0.5) * AREA - this.wind.z * falling,
    )
    particle.velocity.set(0, -FALL_SPEED, 0)
  }

  /** Each flake sways at its own pace */
  protected override steer(particle: PooledParticle, delta: number): void {
    const phase = particle.seed * Math.PI * 2
    particle.velocity.x += Math.sin(particle.age * 1.1 + phase) * SWAY * delta
    particle.velocity.z += Math.cos(particle.age * 0.8 + phase * 1.7) * SWAY * delta
  }

  override update(delta: number): void {
    if (!this.filled && this.emitting) {
      this.filled = true
      this.filling = true
      for (let n = 0; n < RATE * HEIGHT / FALL_SPEED; n++)
        this.emitOne()
      this.filling = false
    }
    super.update(delta)
  }
}

const preview = {
  cameraPosition: [0, 4, 12] as [number, number, number],
  cameraTarget: [0, 3, 0] as [number, number, number],
}

registerParticle('Snow', {
  preview,
  spawn: position => new Snow(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><g stroke="#dbe9ff" stroke-width="3" stroke-linecap="round"><path d="M32 8 V44"/><path d="M16 17 L48 35"/><path d="M16 35 L48 17"/><path d="M26 11 L32 17 L38 11"/></g><circle cx="32" cy="26" r="4" fill="#ffffff"/><path d="M8 54 Q20 48 32 52 T56 52" stroke="#f4f8ff" stroke-width="4" stroke-linecap="round" fill="none"/></svg>`,
})

/** Snow falling around where it is placed, swaying, blown by the wind and settling a while where it lands */
export default class Snow extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new SnowEmitter(position))
  }
}
