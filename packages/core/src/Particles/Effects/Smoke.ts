import type { BufferAttribute, Texture } from 'three'
import { smoothstep, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl'
import { NormalBlending, PointsNodeMaterial, Vector3 } from 'three/webgpu'
import Game from '../../Game'
import Emitter from '../System/Emitter'
import Particle from '../System/Particle'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import { focalScale } from '../System/particleShapes'

/** World units across a puff per unit of its scale, which grows from 2 as it ages */
const PUFF_SIZE = 0.35

/** The project's `smokeTexture` resource, if it has one */
function smokeTexture(): Texture | undefined {
  const tex = Game.instance().resources.items.smokeTexture
  return tex && (tex as Texture).isTexture
    ? tex as Texture
    : undefined
}

export class SmokeParticle extends Particle {
  override startAlpha = 0.5
  velocity!: Vector3

  constructor(lifetime: number, position: Vector3) {
    super(lifetime, position.clone())
    this.reset()
  }

  reset() {
    this.age = 0
    this.velocity = new Vector3(
      (Math.random() - 0.5) * 0.4,
      Math.random() * 0.3 + 0.4,
      (Math.random() - 0.5) * 0.2,
    )
    this.position.set(0, 0, 0)
  }

  /** Carried by the wind (m/s), more as it rises away from the source: fully after its first second and a half */
  drift(wind: Vector3, delta: number) {
    this.position.addScaledVector(wind, delta * Math.min(1, this.age / 1.5))
  }

  override update(delta: number): void {
    this.position.y += delta * 0.1
    this.scale.setScalar(2 + this.age)

    // Update position
    this.position.x += this.velocity.x * delta
    this.position.y += this.velocity.y * delta
    this.position.z += this.velocity.z * delta

    super.update(delta)
  }
}

export class SmokeEmitter extends Emitter {
  static override preview = {
    cameraPosition: [0, 4, 10] as [number, number, number],
    cameraTarget: [0, 3, 0] as [number, number, number],
    create: () => new SmokeEmitter(smokeTexture(), new Vector3(0, 0, 0)),
  }

  declare particles: SmokeParticle[]
  readonly uniforms = {
    uTime: uniform(0),
  }

  /** Without a texture each puff is a soft grey disc */
  constructor(smokeTexture: Texture | undefined, position: Vector3) {
    super(position, new PointsNodeMaterial({
      transparent: true,
      blending: NormalBlending,
      depthWrite: false,
      // A size in the world, so a puff looks smaller the further away it is. Without it each puff was a fixed number of
      // pixels: small up close and huge from afar
      sizeAttenuation: true,
    }), 20, 10)

    // Attenuated, a size of 1 covers 1 / tan(fov / 2) units: times the projection's [1][1] (which is that) it is units
    this.material.sizeNode = this.scaleNode.mul(PUFF_SIZE).mul(focalScale)
    if (smokeTexture) {
      // Top down, like gl_PointCoord
      const tex = texture(smokeTexture, vec2(uv().x, uv().y.oneMinus()))
      this.material.colorNode = vec4(tex.rgb, tex.a.mul(this.alphaNode))
    }
    else {
      const edge = smoothstep(0.5, 0.1, uv().sub(0.5).length())
      this.material.colorNode = vec4(vec3(0.75), edge.mul(this.alphaNode))
    }

    for (let i = 0; i < this.maxParticles; i++) {
      const particle = new SmokeParticle(Math.random() * this.maxLifeTimeParticle + 1, position)
      this.particles.push(particle)
      this.scales[i] = particle.scale.x
      this.alphas[i] = particle.alpha
    }
  }

  /** Puffs out the particles that are done first, then the oldest */
  override burst(count: number): void {
    const order = this.particles
      .map((particle, i) => ({ i, done: particle.age >= particle.decay, age: particle.age }))
      .sort((a, b) => Number(b.done) - Number(a.done) || b.age - a.age)
    for (const { i } of order.slice(0, Math.max(0, Math.floor(count))))
      this.particles[i].reset()
  }

  private readonly wind = new Vector3()

  override update(delta: number): void {
    this.uniforms.uTime.value += delta
    this.windVelocity(this.wind)

    for (let i = 0; i < this.maxParticles; i++) {
      const particle = this.particles[i]

      if (particle.age >= particle.decay) {
        // Respawn the particle, or leave it hidden once stopped
        if (this.emitting)
          particle.reset()
        else
          this.alphas[i] = 0
      }
      else {
        particle.update(delta)
        particle.drift(this.wind, delta)

        // Update position buffer
        this.positions[i * 3] = particle.position.x
        this.positions[i * 3 + 1] = particle.position.y
        this.positions[i * 3 + 2] = particle.position.z

        this.scales[i] = particle.scale.x
        this.alphas[i] = particle.alpha
      }
    }

    // The scales too: the puffs grow as they age
    (this.geometry.getAttribute('aScale') as BufferAttribute).needsUpdate = true;
    (this.geometry.getAttribute('aAlpha') as BufferAttribute).needsUpdate = true;
    (this.geometry.getAttribute('position') as BufferAttribute).needsUpdate = true
  }
}

registerParticle('Smoke', {
  preview: SmokeEmitter.preview,
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M28 54 Q24 44 26 34 Q20 38 16 34 Q18 24 28 22 Q26 16 32 12 Q38 16 36 22 Q46 24 48 34 Q44 38 38 34 Q40 44 36 54 Z" fill="#9aa0a8" opacity="0.7"/><path d="M28 54 Q22 46 24 36 Q18 40 14 36 Q15 26 26 24" fill="#c3c8cf" opacity="0.5"/></svg>`,
  spawn: position => new Smoke(position),
})

export default class Smoke extends ParticleEffect {
  smokeEmitter?: SmokeEmitter

  private readonly offLoaded?: () => void

  constructor(position: Vector3) {
    super()

    const resources = Game.instance().resources
    const create = () => {
      if (!this.smokeEmitter && !this.garbageCollect) {
        this.smokeEmitter = new SmokeEmitter(smokeTexture(), position.clone())
        this.emitters.push(this.smokeEmitter)
      }
    }

    if (smokeTexture() || resources.loaded >= resources.toLoad) {
      create()
    }
    else {
      // A `smokeTexture` resource may still be loading
      resources.on('loaded', create)
      this.offLoaded = () => resources.off('loaded', create)
    }
  }

  override destroy(): void {
    // Removed before the texture loaded: no emitter afterwards
    this.offLoaded?.()
    super.destroy()
  }
}
