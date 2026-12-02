import type { Vector3 } from 'three/webgpu'
import type { PooledParticle } from '../System/PooledEmitter'
import { NormalBlending } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter, { randomDirection } from '../System/PooledEmitter'

/**
 * Chunks of rock and dirt thrown up, falling and bouncing off whatever they land on (terrain, primitives, scattered
 * rocks), rolling to a stop and fading
 */
export class DebrisEmitter extends PooledEmitter {
  constructor(position: Vector3) {
    super(position, {
      maxParticles: 120,
      // A handful every so often while it plays; burst it where something hits
      repeat: { every: 2.5, count: 20 },
      lifetime: [3, 4.5],
      size: [0.13, 0.1],
      color: [0x7A6A58, 0x5E544A],
      fadeIn: 0,
      // Solid until the last fifth of its life
      fadeOut: 0.2,
      gravity: 9.8,
      drag: 0.1,
      bounce: 0.4,
      friction: 0.35,
      // Too heavy for the wind
      windInfluence: 0,
      blending: NormalBlending,
      hardness: 0.85,
    })
  }

  protected spawn(particle: PooledParticle): void {
    particle.position.set(0, 0.3, 0)
    randomDirection(particle.velocity, 1).multiplyScalar(2.5 + Math.random() * 3.5)
    // Thrown up more than out
    particle.velocity.y = Math.abs(particle.velocity.y) + 2
  }
}

const preview = {
  cameraPosition: [0, 2.5, 7] as [number, number, number],
  cameraTarget: [0, 0.8, 0] as [number, number, number],
}

registerParticle('Debris', {
  preview,
  spawn: position => new Debris(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><g fill="#8a7a66"><path d="M14 44 L20 36 L28 40 L26 48 L16 50 Z"/><path d="M36 22 L44 18 L48 26 L42 31 L35 29 Z"/><path d="M40 46 L46 42 L52 46 L49 52 L41 52 Z"/><path d="M24 16 L29 14 L31 19 L26 21 Z"/></g><path d="M6 54 H58" stroke="#8a8f98" stroke-width="2"/><path d="M28 34 Q32 22 36 26" stroke="#c9bba6" stroke-width="1.5" fill="none" stroke-dasharray="2 3"/></svg>`,
})

/** Rocks and dirt thrown up and bouncing off the ground and what's on it: playing, a handful every few seconds */
export default class Debris extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new DebrisEmitter(position))
  }
}
