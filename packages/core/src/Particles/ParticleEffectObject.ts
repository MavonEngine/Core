import type { Object3D } from 'three'
import type ParticleEffect from './System/ParticleEffect'
import { Group, Vector3 } from 'three'
import { WithEditorHelper } from '../Editor/WithEditorHelper'
import Game from '../Game'
import { triggerGraphEvent } from '../Graph/Logic/logicGraphObject'
import GameObject from '../World/GameObject'
import { createParticleEffect, getParticleNames } from './System/ParticlePreviewRegistry'

/*
 * Particle effects as objects a scene saves and logic graphs act on. A `ParticleEffect` scene object plays one of the
 * registered effects (see registerParticle()) in a group of its own, which its transform moves. Graphs reach it, and
 * the effects they spawn, through a ParticleHost: the scene's by default, a preview's own in the graph editor.
 */

export const PARTICLE_EFFECT_TYPE = 'ParticleEffect'

/** The graph event an effect fires once it is stopped and its last particle is gone, with `{ effect: <id> }` */
export const PARTICLES_FINISHED = 'particles.finished'

export interface ParticleEffectProps {
  /** The registered effect it plays, e.g. `Smoke` */
  effect?: string
  /** Whether it plays from the start. Default true; false waits for a graph (or code) to play or burst it */
  playing?: boolean
  /** Whether a Wind in the scene moves its particles. Default true */
  wind?: boolean
  /**
   * Whether its particles that bounce or settle (Sparks, Debris) hit the scene's colliders: terrain, primitives,
   * scatter. Default false: no physics checks, they use the effect's own flat ground
   */
  collider?: boolean
  /**
   * Whether new particles start around the camera rather than where it is placed, for weather that goes where the
   * player goes (Snow, Rain). Those already out stay where they are. Default false
   */
  aroundCamera?: boolean
}

export interface ParticleEffectObjectOptions {
  /** Where its group goes. Default the game's scene */
  parent?: Object3D
  /** Told once it is stopped and its last particle is gone. Default: the logic graphs on this side get On Effect Finished */
  onFinished?(object: ParticleEffectObject): void
  /** Remove itself once finished: a one-off burst spawned by a graph */
  removeWhenFinished?: boolean
}

/**
 * One registered particle effect, played in a group of its own (`instance`) that the editor and graphs move. Control
 * it with `play()`, `stop()` and `burst()`, from code or a graph
 */
export class ParticleEffectObject extends WithEditorHelper(GameObject) {
  /** Holds the effect's emitters: moving it moves the effect */
  readonly instance = new Group()
  readonly props: ParticleEffectProps
  effect: ParticleEffect | null = null
  /** Spawned by a graph rather than placed in the scene */
  spawned = false
  private wasAlive = false

  constructor(id: string | undefined, props: ParticleEffectProps | undefined, position: Vector3, private readonly options: ParticleEffectObjectOptions = {}) {
    super(id, position.clone())
    this.props = { ...props }
    this.instance.position.copy(position)
    this.instance.name = this.props.effect ?? PARTICLE_EFFECT_TYPE
    ;(options.parent ?? Game.instance().scene).add(this.instance)
    this.setEffect(this.props.effect)
  }

  /** Play another registered effect instead, from the start. Undefined, or a name that isn't registered, plays none */
  setEffect(name: string | undefined) {
    this.effect?.destroy()
    this.effect = null
    this.wasAlive = false
    this.props.effect = name
    if (!name || !getParticleNames().includes(name))
      return

    // At the group's origin: the group puts it in place
    this.effect = createParticleEffect(name, new Vector3())
    if (this.effect && this.props.playing === false)
      this.effect.stop(true)
    if (this.effect) {
      this.effect.wind = this.props.wind !== false
      this.effect.collideWithScene = this.props.collider === true
      this.effect.aroundCamera = this.props.aroundCamera === true
    }
    this.adopt()
  }

  /** Whether a Wind in the scene moves its particles */
  get wind(): boolean {
    return this.props.wind !== false
  }

  set wind(value: boolean) {
    this.props.wind = value
      ? undefined
      : false
    if (this.effect)
      this.effect.wind = value
  }

  /** Whether its particles hit the scene's colliders, see `collider` */
  get collider(): boolean {
    return this.props.collider === true
  }

  set collider(value: boolean) {
    this.props.collider = value || undefined
    if (this.effect)
      this.effect.collideWithScene = value
  }

  /** Whether new particles start around the camera, see `aroundCamera` */
  get aroundCamera(): boolean {
    return this.props.aroundCamera === true
  }

  set aroundCamera(value: boolean) {
    this.props.aroundCamera = value || undefined
    if (this.effect)
      this.effect.aroundCamera = value
  }

  get playing(): boolean {
    return this.effect?.playing ?? false
  }

  /** Whether any of its particles are out */
  get alive(): boolean {
    return this.effect?.alive ?? false
  }

  play() {
    this.effect?.play()
  }

  /** No new particles. The ones out decay, or with `clear` go at once */
  stop(clear = false) {
    this.effect?.stop(clear)
  }

  /** Let out `count` particles at once, playing or not */
  burst(count: number) {
    this.effect?.burst(count)
  }

  /** The effect's emitters into the group, also ones it only adds later. Emitters add themselves to the game's scene */
  private adopt() {
    for (const emitter of this.effect?.emitters ?? []) {
      if (emitter.mesh.parent !== this.instance)
        this.instance.add(emitter.mesh)
      // Clicking the particles selects the object
      if (this.editorHelper && emitter.mesh.userData.editorHelper !== this.editorHelper)
        this.tagWithHelper(emitter.mesh)
    }
  }

  update(delta: number): void {
    const effect = this.effect
    if (!effect)
      return
    effect.update(delta)
    this.adopt()

    const alive = effect.alive
    if (this.wasAlive && !alive && !effect.playing)
      this.finished()
    this.wasAlive = alive
  }

  private finished() {
    if (this.options.onFinished)
      this.options.onFinished(this)
    else
      triggerGraphEvent(PARTICLES_FINISHED, { effect: this.id })
    if (this.options.removeWhenFinished)
      this.destroy()
  }

  override destroy(): void {
    this.effect?.destroy()
    this.effect = null
    this.instance.removeFromParent()
    super.destroy()
  }
}

/** Where a logic graph's particle nodes find and spawn effects */
export interface ParticleHost {
  /** The effect with this id: a scene object, or one a graph spawned */
  find(id: string): ParticleEffectObject | undefined
  /**
   * Start a registered effect at `position`, not part of the scene. With `burst` above 0 it lets out that many
   * particles once and removes itself when they are gone, otherwise it plays until stopped or removed
   */
  spawn(effect: string, position: number[], burst: number, options?: { collider?: boolean }): ParticleEffectObject | undefined
}

let spawnedCount = 0

/** An id for a spawned effect that nothing in `taken` has */
export function spawnedEffectId(effect: string, taken: (id: string) => boolean): string {
  const base = `fx_${effect.toLowerCase().replace(/\W/g, '_')}`
  let id = `${base}_${++spawnedCount}`
  while (taken(id))
    id = `${base}_${++spawnedCount}`
  return id
}

/** The game's world: effects placed in the scene and those graphs spawned, by their id */
export const sceneParticles: ParticleHost = {
  find(id) {
    const object = Game.instance().world.entities.items.get(id)
    return object instanceof ParticleEffectObject && !object.garbageCollect
      ? object
      : undefined
  },
  spawn(effect, [x = 0, y = 0, z = 0], burst, options = {}) {
    if (!getParticleNames().includes(effect))
      return undefined
    const items = Game.instance().world.entities.items
    const id = spawnedEffectId(effect, id => items.has(id))
    const object = new ParticleEffectObject(id, { effect, playing: burst <= 0, collider: options.collider || undefined }, new Vector3(x, y, z), { removeWhenFinished: burst > 0 })
    object.spawned = true
    if (burst > 0)
      object.burst(burst)
    Game.instance().world.add({ [id]: object })
    return object
  },
}
