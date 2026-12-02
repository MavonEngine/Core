import type { Vector3 } from 'three/webgpu'
import type { PooledParticle } from '../System/PooledEmitter'
import { AdditiveBlending } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter from '../System/PooledEmitter'

/** A point in a disc of `radius` on the ground, into `out` */
function inDisc(out: Vector3, radius: number): Vector3 {
  const angle = Math.random() * Math.PI * 2
  const r = Math.sqrt(Math.random()) * radius
  return out.set(Math.cos(angle) * r, 0, Math.sin(angle) * r)
}

/** Tongues of flame rising from a small disc, yellow at the base and red as they burn out */
export class FlameEmitter extends PooledEmitter {
  constructor(position: Vector3) {
    super(position, {
      maxParticles: 140,
      rate: 70,
      burstScale: 1,
      lifetime: [0.5, 1.1],
      size: [0.75, 0.15],
      color: [0xFFD36B, 0xE0300A],
      opacity: 0.85,
      fadeIn: 0.15,
      // Hot air: it speeds up as it rises
      gravity: -2,
      drag: 1.2,
      windInfluence: 0.6,
      blending: AdditiveBlending,
      hardness: 0.05,
    })
  }

  protected spawn(particle: PooledParticle): void {
    inDisc(particle.position, 0.3)
    particle.velocity.set((Math.random() - 0.5) * 0.4, 0.8 + Math.random() * 0.8, (Math.random() - 0.5) * 0.4)
  }
}

/** Glowing embers drifting up out of the fire, carried by the wind */
export class EmberEmitter extends PooledEmitter {
  constructor(position: Vector3) {
    super(position, {
      maxParticles: 40,
      rate: 8,
      burstScale: 0.5,
      lifetime: [1.5, 3.5],
      size: [0.07, 0.03],
      color: [0xFFB347, 0xD2381B],
      fadeIn: 0.05,
      gravity: -0.3,
      drag: 0.6,
      windInfluence: 1,
      blending: AdditiveBlending,
      hardness: 0.6,
    })
  }

  protected spawn(particle: PooledParticle): void {
    inDisc(particle.position, 0.25).y = 0.4
    particle.velocity.set((Math.random() - 0.5) * 0.8, 1 + Math.random() * 1.5, (Math.random() - 0.5) * 0.8)
  }
}

const preview = {
  cameraPosition: [0, 1.4, 4] as [number, number, number],
  cameraTarget: [0, 0.8, 0] as [number, number, number],
}

registerParticle('Fire', {
  preview,
  spawn: position => new Fire(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M32 6 C36 18 48 24 46 40 C45 50 38 56 32 56 C24 56 17 50 18 40 C19 32 25 28 26 20 C30 26 30 30 32 32 C34 24 30 14 32 6 Z" fill="#ff7a1a"/><path d="M32 30 C35 38 40 40 39 47 C38 52 35 54 32 54 C28 54 25 51 25 47 C25 42 30 40 32 30 Z" fill="#ffd36b"/></svg>`,
})

/** A campfire: flames and the embers they throw up */
export default class Fire extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new FlameEmitter(position), new EmberEmitter(position.clone()))
  }
}
