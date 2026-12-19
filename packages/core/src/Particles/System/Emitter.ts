import type { Node, PointsNodeMaterial } from 'three/webgpu'
import type Particle from './Particle'
import { Quaternion, Vector3 } from 'three'
import { instancedBufferAttribute } from 'three/tsl'
import { BufferGeometry, InstancedBufferAttribute, Sprite } from 'three/webgpu'
import Game from '../../Game'
import { skyState } from '../../Prefab/Sky/skyState'
import GameObject from '../../World/GameObject'

const _at = new Vector3()
const _turn = new Quaternion()

/** Where the editor's preview of an effect looks from */
export interface EmitterPreviewConfig {
  cameraPosition: [number, number, number]
  cameraTarget: [number, number, number]
  /** No longer used: the preview plays the whole effect, as its registry entry spawns it */
  create?(): InstanceType<typeof Emitter> | null
}

/**
 * Draws its particles as camera facing quads, one instance per particle (WebGPU only draws points 1px wide).
 * Fill `positions`, `scales` and `alphas` and flag them in `update()`; the material reads them through
 * `positionNode`, `scaleNode` and `alphaNode`. The material's `positionNode` is set to the particle's position unless
 * it has one already.
 */
export default abstract class Emitter extends GameObject {
  static preview: EmitterPreviewConfig | null = null
  /**
   * If this is not a continous emitter it automatically destroys
   * itself when all particles have decayed
   */
  continoues = true

  /**
   * Mark for garbage collection
   */
  override garbageCollect = false

  /**
   * Whether it lets out new particles. Stopped, the ones already out keep going until they decay. An emitter whose
   * particles don't decay (like Rain's) fades out instead
   */
  emitting = true

  /**
   * How much a Wind in the scene carries its particles: 1 with the air, 0 not at all. Read it in `update()` through
   * `windVelocity()`, which is zero without a Wind
   */
  windInfluence = 1

  /**
   * Whether its particles hit the colliders of the game's physics world, for emitters whose particles bounce or stick.
   * Off by default: no physics checks at all, they bounce off or settle on the emitter's own ground (its y = 0). The
   * editor's previews, which play effects away from the scene, never turn it on
   */
  collideWithScene = false

  /**
   * Whether new particles start around the camera rather than the emitter, for weather and the like: an area that
   * goes where the player goes. Only sideways: they keep their height against the emitter. The particles already out
   * stay where they are in the world
   */
  aroundCamera = false

  /** Whether the wind moves it at all: a switch for whoever uses the effect, beside the effect's own `windInfluence` */
  windEnabled = true

  material: PointsNodeMaterial
  /** Holds the particle attributes as `position`, `aScale` and `aAlpha` */
  geometry: BufferGeometry
  mesh: Sprite

  positions: Float32Array<ArrayBuffer>
  scales: Float32Array<ArrayBuffer>
  alphas: Float32Array<ArrayBuffer>

  /** Each particle's position, relative to the emitter */
  readonly positionNode: Node<'vec3'>
  readonly scaleNode: Node<'float'>
  readonly alphaNode: Node<'float'>

  maxLifeTimeParticle: number
  maxParticles!: number

  particles: Particle[] = []

  constructor(position: Vector3, material: PointsNodeMaterial, maxParticles: number, maxLifeTimeParticle: number) {
    super()

    this.maxParticles = maxParticles
    this.maxLifeTimeParticle = maxLifeTimeParticle

    this.material = material

    this.geometry = new BufferGeometry()
    this.positions = new Float32Array(this.maxParticles * 3)
    this.scales = new Float32Array(this.maxParticles)
    this.alphas = new Float32Array(this.maxParticles)

    const positionAttribute = new InstancedBufferAttribute(this.positions, 3)
    const scaleAttribute = new InstancedBufferAttribute(this.scales, 1)
    const alphaAttribute = new InstancedBufferAttribute(this.alphas, 1)
    this.geometry.setAttribute('position', positionAttribute)
    this.geometry.setAttribute('aScale', scaleAttribute)
    this.geometry.setAttribute('aAlpha', alphaAttribute)

    this.positionNode = instancedBufferAttribute(positionAttribute, 'vec3') as unknown as Node<'vec3'>
    this.scaleNode = instancedBufferAttribute(scaleAttribute, 'float') as unknown as Node<'float'>
    this.alphaNode = instancedBufferAttribute(alphaAttribute, 'float') as unknown as Node<'float'>
    material.positionNode ??= this.positionNode

    this.mesh = new Sprite(material)
    this.mesh.count = maxParticles
    // The particles spread out from the emitter, where a sprite's bounds would put them all
    this.mesh.frustumCulled = false
    this.mesh.position.set(position.x, position.y, position.z)

    Game.instance().scene.add(this.mesh)
  }

  /**
   * The air's velocity at the emitter (m/s, see skyState.windAt) times `windInfluence`, turned into the emitter's own
   * space like its particles' positions. Zero without a Wind in the scene
   */
  windVelocity(out = new Vector3()): Vector3 {
    if (!this.windEnabled || !this.windInfluence || !skyState.wind)
      return out.set(0, 0, 0)
    this.mesh.getWorldPosition(_at)
    skyState.windAt(_at.x, _at.z, out).multiplyScalar(this.windInfluence)
    return out.applyQuaternion(this.mesh.getWorldQuaternion(_turn).invert())
  }

  /**
   * How far the camera is from the emitter sideways (y = 0), in the emitter's own space: where `aroundCamera` puts
   * new particles. Zero with it off
   */
  cameraOffset(out = new Vector3()): Vector3 {
    if (!this.aroundCamera)
      return out.set(0, 0, 0)
    const camera = Game.instance().camera?.worldPosition
    if (!camera)
      return out.set(0, 0, 0)
    this.mesh.getWorldPosition(_at)
    out.set(camera.x - _at.x, 0, camera.z - _at.z)
    return out.applyQuaternion(this.mesh.getWorldQuaternion(_turn).invert())
  }

  /** Whether any of its particles are still out */
  get alive(): boolean {
    return this.particles.some(particle => particle.age < particle.decay)
  }

  /** Let out up to `count` particles at once, emitting or not. Does nothing for an emitter that can't */
  burst(_count: number): void {}

  /** Take the particles that are out away at once */
  clear(): void {
    for (const particle of this.particles)
      particle.age = particle.decay
    this.alphas.fill(0)
    this.geometry.attributes.aAlpha.needsUpdate = true
  }

  /**
   * Remove everything from the scene. Only the first call does anything
   */
  override destroy() {
    if (this.garbageCollect && !this.mesh.parent)
      return
    super.destroy()

    // Wherever it was put: the game's scene, an effect's group or a preview's scene
    this.mesh.removeFromParent()
    this.geometry.dispose()
    this.material.dispose()
  }

  update(_delta: number): void {
    // Mark attribute as needing update
    this.geometry.attributes.aScale.needsUpdate = true
    this.geometry.attributes.aAlpha.needsUpdate = true
    this.geometry.attributes.position.needsUpdate = true

    if (!this.continoues && !this.alive) {
      this.destroy()
    }
  }
}
