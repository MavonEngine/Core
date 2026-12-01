import type { Blending, BufferAttribute, ColorRepresentation, Texture } from 'three'
import type { Node } from 'three/webgpu'
import { instancedBufferAttribute, mix, texture, uniform, uv, vec2, vec4 } from 'three/tsl'
import { AdditiveBlending, Color, InstancedBufferAttribute, PointsNodeMaterial, Vector3 } from 'three/webgpu'
import Emitter from './Emitter'
import Particle from './Particle'
import { focalScale, softDisc } from './particleShapes'

/** A particle of a PooledEmitter: dead (age past its decay) until the emitter lets it out */
export class PooledParticle extends Particle {
  readonly velocity = new Vector3()
  /** 0 – 1, picked when it is let out: for sizes and colors that differ from particle to particle */
  seed = 0

  constructor() {
    super(0, new Vector3())
  }
}

export interface PooledEmitterOptions {
  /** The most particles out at once */
  maxParticles: number
  /** Particles a second while emitting. 0 for an emitter that only bursts */
  rate?: number
  /** While emitting, burst `count` particles every `every` seconds (a puff, a bang), the first at once */
  repeat?: { every: number, count: number }
  /** What `burst(count)` lets out is `count` times this: an explosion's flash lets out fewer than its sparks */
  burstScale?: number
  /** How long a particle lives (s), picked between the two */
  lifetime: [number, number]
  /** World units across, at the start and the end of its life */
  size: [number, number]
  /** Its color at the start and the end of its life */
  color: [ColorRepresentation, ColorRepresentation]
  /** Its opacity at its fullest */
  opacity?: number
  /** The part of its life it takes to fade in (0 – 1). It fades out over the rest. Default 0.1 */
  fadeIn?: number
  /** Downward acceleration (m/s²): 9.8 falls like a stone, a negative one rises like hot air. Default 0 */
  gravity?: number
  /** How fast the air slows it (per second). Default 0 */
  drag?: number
  /** Bounces off the ground (y = 0 of the emitter) keeping this much of its speed, unset to fall through */
  bounce?: number
  /** How much a Wind in the scene carries it, see Emitter.windInfluence. Default 1 */
  windInfluence?: number
  blending?: Blending
  /** Each particle's look: this texture, or a round dot */
  texture?: Texture
  /** For the round dot: 0 a soft glow, near 1 crisp. Default 0.2 */
  hardness?: number
}

const _wind = new Vector3()

/**
 * An emitter that simulates its particles on the CPU from a pool: let out at a rate, in bursts or both, each moving
 * with its velocity, gravity, drag and the wind, growing or shrinking and changing color over its life. Subclasses
 * say where a new particle starts and how fast it goes, in `spawn()`. Positions are relative to the emitter.
 */
export default abstract class PooledEmitter extends Emitter {
  declare particles: PooledParticle[]
  readonly options: Required<Omit<PooledEmitterOptions, 'repeat' | 'bounce' | 'texture'>> & Pick<PooledEmitterOptions, 'repeat' | 'bounce' | 'texture'>
  /** Each particle's age against its life, 0 – 1, for the color */
  readonly lives: Float32Array<ArrayBuffer>
  readonly lifeNode: Node<'float'>
  readonly uniforms = {
    startColor: uniform(new Color()),
    endColor: uniform(new Color()),
  }

  /** Particles owed to the rate, carried to the next update */
  private owed = 0
  /** Seconds to the next repeat burst */
  private nextRepeat = 0
  /** Where the search for a free particle starts */
  private cursor = 0

  constructor(position: Vector3, options: PooledEmitterOptions) {
    super(position, new PointsNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: options.blending ?? AdditiveBlending,
      sizeAttenuation: true,
    }), options.maxParticles, options.lifetime[1])

    this.options = {
      rate: 0,
      burstScale: 1,
      opacity: 1,
      fadeIn: 0.1,
      gravity: 0,
      drag: 0,
      windInfluence: 1,
      blending: AdditiveBlending,
      hardness: 0.2,
      ...options,
    }
    this.windInfluence = this.options.windInfluence

    for (let i = 0; i < this.maxParticles; i++)
      this.particles.push(new PooledParticle())

    this.lives = new Float32Array(this.maxParticles)
    const lifeAttribute = new InstancedBufferAttribute(this.lives, 1)
    this.geometry.setAttribute('aLife', lifeAttribute)
    this.lifeNode = instancedBufferAttribute(lifeAttribute, 'float') as unknown as Node<'float'>

    this.uniforms.startColor.value.set(options.color[0])
    this.uniforms.endColor.value.set(options.color[1])
    const shape = options.texture
      ? texture(options.texture, vec2(uv().x, uv().y.oneMinus())).a
      : softDisc(this.options.hardness)
    const color = mix(this.uniforms.startColor, this.uniforms.endColor, this.lifeNode)
    this.material.sizeNode = this.scaleNode.mul(focalScale)
    this.material.colorNode = vec4(color, shape.mul(this.alphaNode))
  }

  /** Set a new particle going: where it starts (`particle.position`) and how fast (`particle.velocity`) */
  protected abstract spawn(particle: PooledParticle): void

  /** Let one particle out, if one is free */
  protected emitOne(): boolean {
    for (let n = 0; n < this.maxParticles; n++) {
      const i = (this.cursor + n) % this.maxParticles
      const particle = this.particles[i]
      if (particle.age < particle.decay)
        continue
      this.cursor = (i + 1) % this.maxParticles
      const [shortest, longest] = this.options.lifetime
      particle.age = 0
      particle.decay = shortest + Math.random() * (longest - shortest)
      particle.seed = Math.random()
      particle.position.set(0, 0, 0)
      particle.velocity.set(0, 0, 0)
      this.spawn(particle)
      return true
    }
    return false
  }

  /** `count` times its `burstScale`, at least one for any count */
  burst(count: number): void {
    if (count <= 0)
      return
    const scaled = Math.max(1, Math.round(count * this.options.burstScale))
    for (let n = 0; n < scaled; n++) {
      if (!this.emitOne())
        return
    }
  }

  update(delta: number): void {
    const { rate, repeat, gravity, drag, bounce, size, opacity, fadeIn } = this.options

    if (this.emitting) {
      this.owed += rate * delta
      while (this.owed >= 1) {
        this.owed--
        this.emitOne()
      }
      if (repeat) {
        this.nextRepeat -= delta
        if (this.nextRepeat <= 0) {
          this.nextRepeat += repeat.every
          // Not a pile of bursts after a long pause
          this.nextRepeat = Math.max(this.nextRepeat, 0)
          this.burst(repeat.count)
        }
      }
    }
    else {
      this.owed = 0
      // Playing again bursts at once
      this.nextRepeat = 0
    }

    const wind = this.windVelocity(_wind)
    const slow = Math.max(0, 1 - drag * delta)
    for (let i = 0; i < this.maxParticles; i++) {
      const particle = this.particles[i]
      if (particle.age >= particle.decay) {
        this.alphas[i] = 0
        continue
      }
      particle.age += delta
      const t = Math.min(1, particle.age / particle.decay)

      const velocity = particle.velocity
      velocity.y -= gravity * delta
      velocity.multiplyScalar(slow)
      particle.position.addScaledVector(velocity, delta).addScaledVector(wind, delta)
      if (bounce !== undefined && particle.position.y < 0 && velocity.y < 0) {
        particle.position.y = 0
        velocity.y *= -bounce
        velocity.x *= bounce
        velocity.z *= bounce
      }

      this.positions[i * 3] = particle.position.x
      this.positions[i * 3 + 1] = particle.position.y
      this.positions[i * 3 + 2] = particle.position.z
      this.scales[i] = size[0] + (size[1] - size[0]) * t
      this.alphas[i] = opacity * Math.min(1, fadeIn > 0
        ? t / fadeIn
        : 1) * (1 - t)
      this.lives[i] = t
    }

    for (const name of [
      'position',
      'aScale',
      'aAlpha',
      'aLife',
    ])
      (this.geometry.getAttribute(name) as BufferAttribute).needsUpdate = true
  }
}

/** A random direction, `out` set to it at length 1. With `up` 0 – 1, that share of those pointing down point up instead */
export function randomDirection(out: Vector3, up = 0): Vector3 {
  let y = Math.random() * 2 - 1
  if (y < 0 && Math.random() < up)
    y = -y
  const angle = Math.random() * Math.PI * 2
  const ring = Math.sqrt(1 - y * y)
  return out.set(Math.cos(angle) * ring, y, Math.sin(angle) * ring)
}
