import type { Vector3 } from 'three/webgpu'
import type { PooledEmitterOptions, PooledParticle } from '../System/PooledEmitter'
import { AdditiveBlending } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter, { randomDirection } from '../System/PooledEmitter'

/** Hot sparks flying out and up, falling and bouncing off the ground as they cool */
export class SparkEmitter extends PooledEmitter {
  private readonly speed: [number, number]

  /** `speed`: how fast they fly out (m/s), between the two. The rest as PooledEmitter's */
  constructor(position: Vector3, options: Pick<PooledEmitterOptions, 'rate' | 'repeat' | 'burstScale'> & { speed?: [number, number] } = {}) {
    super(position, {
      maxParticles: 200,
      rate: options.rate ?? 40,
      repeat: options.repeat,
      burstScale: options.burstScale ?? 1,
      lifetime: [0.4, 1.1],
      size: [0.07, 0.02],
      color: [0xFFF4C2, 0xFF5A14],
      fadeIn: 0,
      gravity: 9.8,
      drag: 0.4,
      bounce: 0.35,
      windInfluence: 0.15,
      blending: AdditiveBlending,
      hardness: 0.7,
    })
    this.speed = options.speed ?? [2.5, 6]
  }

  protected spawn(particle: PooledParticle): void {
    particle.position.set(0, 0.05, 0)
    const [slowest, fastest] = this.speed
    randomDirection(particle.velocity, 0.85).multiplyScalar(slowest + Math.random() * (fastest - slowest))
  }
}

const preview = {
  cameraPosition: [0, 1.5, 5] as [number, number, number],
  cameraTarget: [0, 0.6, 0] as [number, number, number],
}

registerParticle('Sparks', {
  preview,
  spawn: position => new Sparks(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><g stroke-linecap="round" stroke-width="3"><path d="M32 40 L14 18" stroke="#ffd36b"/><path d="M32 40 L28 10" stroke="#fff4c2"/><path d="M32 40 L48 14" stroke="#ffb347"/><path d="M32 40 L54 30" stroke="#ff7a1a"/><path d="M32 40 L10 34" stroke="#ff7a1a"/></g><circle cx="32" cy="42" r="5" fill="#fff4c2"/><path d="M8 54 H56" stroke="#8a8f98" stroke-width="2"/></svg>`,
})

/** A shower of sparks, like a grinder's. Burst it for one bang of sparks */
export default class Sparks extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new SparkEmitter(position))
  }
}
