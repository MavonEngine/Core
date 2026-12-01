import type { PooledEmitterOptions, PooledParticle } from '../System/PooledEmitter'
import { AdditiveBlending, NormalBlending, Vector3 } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter, { randomDirection } from '../System/PooledEmitter'
import { SparkEmitter } from './Sparks'

/** How often a playing explosion goes off (s), and how big a bang that is (what burst() is told) */
const EVERY = 3
const BANG = 30

/** One part of the bang: its particles start near the middle and fly out at a speed between `speed`'s two */
class BlastEmitter extends PooledEmitter {
  constructor(position: Vector3, options: PooledEmitterOptions, private readonly speed: [number, number], private readonly up = 0.3) {
    super(position, options)
  }

  protected spawn(particle: PooledParticle): void {
    const [slowest, fastest] = this.speed
    randomDirection(particle.velocity, this.up).multiplyScalar(slowest + Math.random() * (fastest - slowest))
    particle.position.copy(particle.velocity).multiplyScalar(0.05)
    particle.position.y += 0.5
  }
}

const repeat = { every: EVERY, count: BANG }

/** The flash: a couple of big, short-lived glows */
export function flashEmitter(position: Vector3): PooledEmitter {
  return new BlastEmitter(position, {
    maxParticles: 4,
    repeat,
    burstScale: 2 / BANG,
    lifetime: [0.12, 0.22],
    size: [3, 5],
    color: [0xFFFBE6, 0xFFC04D],
    fadeIn: 0,
    windInfluence: 0,
    blending: AdditiveBlending,
    hardness: 0,
  }, [0, 0.2])
}

/** The fireball: hot gas thrown out and stopped by the air */
export function fireballEmitter(position: Vector3): PooledEmitter {
  return new BlastEmitter(position, {
    maxParticles: 60,
    repeat,
    burstScale: 1,
    lifetime: [0.45, 0.9],
    size: [0.9, 1.8],
    color: [0xFFE08A, 0xC2260A],
    opacity: 0.9,
    fadeIn: 0.05,
    gravity: -1.5,
    drag: 3.5,
    windInfluence: 0.3,
    blending: AdditiveBlending,
    hardness: 0.05,
  }, [2, 6])
}

/** The smoke left behind, rising and blowing away */
export function blastSmokeEmitter(position: Vector3): PooledEmitter {
  return new BlastEmitter(position, {
    maxParticles: 40,
    repeat,
    burstScale: 0.7,
    lifetime: [2, 3.5],
    size: [1, 3.2],
    color: [0x4A4744, 0x8A8682],
    opacity: 0.55,
    fadeIn: 0.15,
    gravity: -0.5,
    drag: 1.8,
    windInfluence: 1,
    blending: NormalBlending,
    hardness: 0,
  }, [1, 3], 0.6)
}

const preview = {
  cameraPosition: [0, 3, 11] as [number, number, number],
  cameraTarget: [0, 1.5, 0] as [number, number, number],
}

registerParticle('Explosion', {
  preview,
  spawn: position => new Explosion(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M32 4 L37 22 L54 12 L44 28 L60 34 L42 38 L50 56 L34 44 L26 60 L24 42 L6 48 L18 34 L4 24 L22 24 L16 8 L30 20 Z" fill="#ff7a1a"/><path d="M32 18 L35 28 L44 24 L39 33 L48 37 L37 39 L40 48 L32 42 L27 50 L26 40 L16 42 L23 34 L15 28 L25 28 L22 20 L30 26 Z" fill="#ffd36b"/><circle cx="32" cy="34" r="5" fill="#fffbe6"/></svg>`,
})

/** A bang: a flash, a fireball, sparks and the smoke left behind. Playing, it goes off every few seconds */
export default class Explosion extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    const at = () => new Vector3().copy(position)
    const sparks = new SparkEmitter(at(), {
      rate: 0,
      repeat,
      speed: [5, 12],
      burstScale: 1.5,
    })
    this.emitters.push(flashEmitter(at()), fireballEmitter(at()), sparks, blastSmokeEmitter(at()))
  }
}
