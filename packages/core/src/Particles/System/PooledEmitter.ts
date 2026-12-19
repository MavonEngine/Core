import type { Ray, World } from '@dimforge/rapier3d-compat'
import type { Blending, BufferAttribute, ColorRepresentation, Texture } from 'three'
import type { Node } from 'three/webgpu'
import RAPIER from '@dimforge/rapier3d-compat'
import { instancedBufferAttribute, mix, texture, uniform, uv, vec2, vec4 } from 'three/tsl'
import { AdditiveBlending, Color, InstancedBufferAttribute, Matrix4, PointsNodeMaterial, Quaternion, Vector3 } from 'three/webgpu'
import Game from '../../Game'
import Emitter from './Emitter'
import Particle from './Particle'
import { recordParticleContact } from './particleContacts'
import { focalScale, softDisc } from './particleShapes'

/** A particle of a PooledEmitter: dead (age past its decay) until the emitter lets it out */
export class PooledParticle extends Particle {
  readonly velocity = new Vector3()
  /** 0 – 1, picked when it is let out: for sizes and colors that differ from particle to particle */
  seed = 0
  /** It stuck where it hit (see `stick`): it stays put until it decays */
  landed = false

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
  /** The part of its life it takes to fade in (0 – 1). Default 0.1 */
  fadeIn?: number
  /** The part of its life, at the end, it fades out over (0 – 1). Default 1: all along */
  fadeOut?: number
  /** Downward acceleration (m/s²): 9.8 falls like a stone, a negative one rises like hot air. Default 0 */
  gravity?: number
  /** How fast the air slows it (per second). Default 0 */
  drag?: number
  /**
   * Bounces off what it hits, keeping this much of its speed away from the surface; unset to pass through everything.
   * It hits the colliders of the game's physics world (terrain, primitives, scatter, the ground), see `collideWithScene`;
   * without one, the ground of the emitter (its y = 0)
   */
  bounce?: number
  /** How much of its speed along the surface it loses on each bounce, and each moment it lies on it (0 – 1). Default 0.3 */
  friction?: number
  /**
   * Stays where it first hits something, as `bounce` would find it, instead of bouncing: snow settling, drops on a
   * window. Lying there it no longer moves or casts rays, so it costs next to nothing
   */
  stick?: boolean
  /** How long a particle that stuck stays (s), picked between the two, before it decays. Default: the rest of its life */
  restFor?: [number, number]
  /** How much particles' sizes differ (0 – 1): 0.4 makes some up to 40% smaller. Default 0 */
  sizeVariation?: number
  /** How much a Wind in the scene carries it, see Emitter.windInfluence. Default 1 */
  windInfluence?: number
  blending?: Blending
  /** Each particle's look: this texture, or a round dot */
  texture?: Texture
  /** For the round dot: 0 a soft glow, near 1 crisp. Default 0.2 */
  hardness?: number
}

const _from = new Vector3()
const _step = new Vector3()
const _normal = new Vector3()
const _hitAt = new Vector3()
const _offset = new Vector3()
const _toLocal = new Matrix4()
const _turn = new Quaternion()
/** Made on first use: Rapier is loaded by then, as the game has a physics world */
let _ray: Ray | undefined
/** How far off a surface a particle is put back (m) */
const SKIN = 0.01
/** Slower than this away from a surface (m/s), it stops bouncing and lies on it */
const REST_SPEED = 0.4

/**
 * Bounce `velocity` off a surface with normal `n` (unit length, both in the same space): what goes into the surface
 * comes back out times `bounce`, what goes along it loses `friction`. Slow enough, it stays on the surface
 */
export function bounceOff(velocity: Vector3, n: Vector3, bounce: number, friction: number): void {
  const into = velocity.dot(n)
  if (into >= 0)
    return
  velocity.addScaledVector(n, -into).multiplyScalar(1 - friction)
  const away = -into * bounce
  if (away > REST_SPEED)
    velocity.addScaledVector(n, away)
}

/**
 * An emitter that simulates its particles on the CPU from a pool: let out at a rate, in bursts or both, each moving
 * with its velocity, gravity, drag and the wind, growing or shrinking and changing color over its life. Subclasses
 * say where a new particle starts and how fast it goes, in `spawn()`. Positions are relative to the emitter.
 */
export default abstract class PooledEmitter extends Emitter {
  declare particles: PooledParticle[]
  readonly options: Required<Omit<PooledEmitterOptions, 'repeat' | 'bounce' | 'texture' | 'restFor'>> & Pick<PooledEmitterOptions, 'repeat' | 'bounce' | 'texture' | 'restFor'>
  /** The wind its particles move with this update (m/s, in its own space), for `spawn()` and `steer()` */
  protected readonly wind = new Vector3()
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
      fadeOut: 1,
      gravity: 0,
      drag: 0,
      windInfluence: 1,
      friction: 0.3,
      stick: false,
      sizeVariation: 0,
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
      particle.landed = false
      particle.position.set(0, 0, 0)
      particle.velocity.set(0, 0, 0)
      this.spawn(particle)
      particle.position.add(this.cameraOffset(_offset))
      return true
    }
    return false
  }

  /** Extra forces on a particle in flight, each update before it moves: a sway, a pull. Change its velocity */
  protected steer(_particle: PooledParticle, _delta: number): void {}

  /** Off the emitter's own ground, y = 0 */
  private hitGround(particle: PooledParticle, bounce: number, friction: number) {
    particle.position.y = 0
    this.bounceOrStick(particle, _normal.set(0, 1, 0), bounce, friction)
  }

  private bounceOrStick(particle: PooledParticle, n: Vector3, bounce: number, friction: number) {
    if (!this.options.stick) {
      bounceOff(particle.velocity, n, bounce, friction)
      return
    }
    particle.landed = true
    particle.velocity.set(0, 0, 0)
    const restFor = this.options.restFor
    if (restFor)
      particle.decay = particle.age + restFor[0] + Math.random() * (restFor[1] - restFor[0])
  }

  /**
   * Off the first collider the step from `_from` to the particle's position crosses: put back on the surface, just
   * off it, and its velocity bounced. A step starting inside a collider passes through, so nothing sticks
   */
  private hitScene(physics: World, particle: PooledParticle, bounce: number, friction: number) {
    const matrix = this.mesh.matrixWorld
    _from.applyMatrix4(matrix)
    _step.copy(particle.position).applyMatrix4(matrix).sub(_from)
    const length = _step.length()
    if (length < 1e-6)
      return
    _step.divideScalar(length)
    const ray = _ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 })
    ray.origin = { x: _from.x, y: _from.y, z: _from.z }
    ray.dir = { x: _step.x, y: _step.y, z: _step.z }
    const hit = physics.castRayAndGetNormal(ray, length, true)
    if (!hit || hit.timeOfImpact <= 0)
      return

    const n = _normal.set(hit.normal.x, hit.normal.y, hit.normal.z)
    // For the physics debug view, which can't see particles otherwise
    if (Game.instance().physicsDebugRender?.enabled)
      recordParticleContact(_hitAt.copy(_from).addScaledVector(_step, hit.timeOfImpact), n)
    // Just off the surface, so the next step starts outside it
    particle.position.copy(_from).addScaledVector(_step, hit.timeOfImpact).addScaledVector(n, SKIN).applyMatrix4(_toLocal)
    this.bounceOrStick(particle, n.applyQuaternion(_turn), bounce, friction)
  }

  /** `count` times its `burstScale`, at least one for any count */
  override burst(count: number): void {
    if (count <= 0)
      return
    const scaled = Math.max(1, Math.round(count * this.options.burstScale))
    for (let n = 0; n < scaled; n++) {
      if (!this.emitOne())
        return
    }
  }

  override update(delta: number): void {
    const { rate, repeat, gravity, drag, friction, stick, size, sizeVariation, opacity, fadeIn, fadeOut } = this.options
    // Sticking particles hit things as bouncing ones do, and stay
    const bounce = this.options.bounce ?? (stick
      ? 0
      : undefined)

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

    const wind = this.windVelocity(this.wind)
    const slow = Math.max(0, 1 - drag * delta)
    const physics = bounce !== undefined && this.collideWithScene
      ? Game.instance().physicsWorld
      : undefined
    if (physics) {
      this.mesh.updateMatrixWorld()
      _toLocal.copy(this.mesh.matrixWorld).invert()
      this.mesh.getWorldQuaternion(_turn).invert()
    }
    for (let i = 0; i < this.maxParticles; i++) {
      const particle = this.particles[i]
      if (particle.age >= particle.decay) {
        this.alphas[i] = 0
        continue
      }
      particle.age += delta
      const t = Math.min(1, particle.age / particle.decay)

      if (!particle.landed) {
        const velocity = particle.velocity
        this.steer(particle, delta)
        velocity.y -= gravity * delta
        velocity.multiplyScalar(slow)
        _from.copy(particle.position)
        particle.position.addScaledVector(velocity, delta).addScaledVector(wind, delta)
        if (bounce !== undefined) {
          if (physics)
            this.hitScene(physics, particle, bounce, friction)
          else if (particle.position.y < 0 && velocity.y < 0)
            this.hitGround(particle, bounce, friction)
        }
      }

      this.positions[i * 3] = particle.position.x
      this.positions[i * 3 + 1] = particle.position.y
      this.positions[i * 3 + 2] = particle.position.z
      this.scales[i] = (size[0] + (size[1] - size[0]) * t) * (1 - sizeVariation * particle.seed)
      this.alphas[i] = opacity * Math.min(1, fadeIn > 0
        ? t / fadeIn
        : 1) * Math.min(1, (1 - t) / Math.max(fadeOut, 1e-3))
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
