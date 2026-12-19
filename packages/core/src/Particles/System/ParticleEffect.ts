import type { Vector3 } from 'three'
import type { EditorHelperAttachment } from '../../Editor/EditorHelper'
import type Emitter from './Emitter'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import GameObject from '../../World/GameObject'

/**
 * A particle effect can be made up of multiple emitters.
 * For example a gunshot has smoke and sparks as individual emmiters.
 *
 * `play()`, `stop()` and `burst()` act on all of them, also on emitters an effect only adds later (e.g. once a
 * texture has loaded).
 */
export default class ParticleEffect extends WithEditorHelper(GameObject) implements EditorHelperAttachment {
  emitters: Emitter[] = []
  persistent = false

  /** Whether a Wind in the scene moves its particles. Each emitter's `windInfluence` says how much */
  wind = true

  /** Whether its particles hit the scene's colliders, see Emitter.collideWithScene. Off by default */
  collideWithScene = false

  /** Whether new particles start around the camera, see Emitter.aroundCamera. Off by default */
  aroundCamera = false

  private _playing = true
  /** The emitters the play state was handed to */
  private readonly known = new WeakSet<Emitter>()

  /** Whether its emitters let out new particles */
  get playing(): boolean {
    return this._playing
  }

  /** Whether any particles are still out. A stopped effect is finished once this turns false */
  get alive(): boolean {
    return this.emitters.some(emitter => emitter.alive)
  }

  /** Let out new particles again */
  play(): void {
    this._playing = true
    this.emitters.forEach((emitter) => {
      this.known.add(emitter)
      emitter.emitting = true
    })
  }

  /** No new particles: the ones out decay, or with `clear` are taken away at once */
  stop(clear = false): void {
    this._playing = false
    this.emitters.forEach((emitter) => {
      this.known.add(emitter)
      emitter.emitting = false
      if (clear)
        emitter.clear()
    })
  }

  /** Let out `count` particles at once from each emitter, playing or not */
  burst(count: number): void {
    this.emitters.forEach(emitter => emitter.burst(count))
  }

  override destroy(): void {
    this.emitters.forEach(e => e.destroy())
    this.emitters = []
    super.destroy()
  }

  onMove(delta: Vector3): void {
    this.emitters.forEach(e => e.mesh.position.add(delta))
  }

  update(delta: number): void {
    for (const emitter of this.emitters) {
      if (this.known.has(emitter))
        continue
      // Added since play() / stop(): it starts the way the effect is
      this.known.add(emitter)
      emitter.emitting = this._playing
      if (!this._playing)
        emitter.clear()
    }

    this.emitters.forEach((emitter) => {
      emitter.windEnabled = this.wind
      emitter.collideWithScene = this.collideWithScene
      emitter.aroundCamera = this.aroundCamera
      emitter.update(delta)
    })
    this.emitters = this.emitters.filter((emitter) => {
      if (emitter.garbageCollect) {
        emitter.destroy()
      }

      return !emitter.garbageCollect
    })
  }
}
