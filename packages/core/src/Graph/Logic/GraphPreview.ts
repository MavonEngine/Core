import type { Object3D } from 'three'
import type { ParticleHost } from '../../Particles/ParticleEffectObject'
import type { GraphEntity } from '../NodeRegistry'
import type { GraphData, GraphValue } from '../types'
import { BoxGeometry, EdgesGeometry, Group, LineBasicMaterial, LineSegments, Vector3 } from 'three'
import { ParticleEffectObject, PARTICLES_FINISHED, spawnedEffectId } from '../../Particles/ParticleEffectObject'
import { getParticleNames } from '../../Particles/System/ParticlePreviewRegistry'
import { GraphRuntime } from './GraphRuntime'

/** The id Self has in a preview */
export const PREVIEW_SELF = 'self'

export interface GraphPreviewOptions {
  /** The registered particle effect Self is. Without one Self is a box marker */
  selfEffect?: string
  /** Where its Log nodes write */
  log?(message: string): void
  /** Told each step as it runs */
  onStep?(node: string): void
}

/** Reads and moves the Object3D `target()` gives at the time */
function objectEntity(id: string, target: () => Object3D): GraphEntity {
  return {
    id,
    getPosition: () => target().position.toArray(),
    setPosition: ([x = 0, y = 0, z = 0]) => {
      target().position.set(x, y, z)
    },
    getRotation: () => {
      const { x, y, z } = target().rotation
      return [x, y, z]
    },
    setRotation: ([x = 0, y = 0, z = 0]) => {
      target().rotation.set(x, y, z)
    },
    getScale: () => target().scale.toArray(),
    setScale: ([x = 1, y = 1, z = 1]) => {
      target().scale.set(x, y, z)
    },
  }
}

/**
 * A logic graph running in a world of its own, for the graph editor: what it spawns and moves lives under `root`,
 * which the preview draws, so the scene stays as it is. Self is a particle effect or a marker; the scene's objects
 * aren't there, and messages it sends only reach itself.
 */
export class GraphPreview {
  /** What the preview draws */
  readonly root = new Group()
  runtime?: GraphRuntime
  private readonly effects = new Map<string, ParticleEffectObject>()
  private readonly marker: LineSegments
  private self: Object3D

  constructor() {
    const box = new BoxGeometry(0.6, 0.6, 0.6)
    this.marker = new LineSegments(new EdgesGeometry(box), new LineBasicMaterial({ color: 0xFFAA00 }))
    box.dispose()
    this.self = this.marker
  }

  private readonly particles: ParticleHost = {
    find: id => this.effects.get(id),
    spawn: (effect, [x = 0, y = 0, z = 0], burst) => {
      if (!getParticleNames().includes(effect))
        return undefined
      const id = spawnedEffectId(effect, id => this.effects.has(id))
      const object = this.addEffect(id, effect, new Vector3(x, y, z), burst > 0)
      object.spawned = true
      if (burst > 0)
        object.burst(burst)
      return object
    },
  }

  private addEffect(id: string, effect: string, position: Vector3, once: boolean): ParticleEffectObject {
    const object = new ParticleEffectObject(id, { effect, playing: !once }, position, {
      parent: this.root,
      onFinished: finished => this.runtime?.trigger(PARTICLES_FINISHED, { effect: finished.id }),
      removeWhenFinished: once,
    })
    // Away from the scene: its colliders aren't here
    if (object.effect)
      object.effect.collideWithScene = false
    this.effects.set(id, object)
    return object
  }

  /** Run `graph` from the start, in a fresh world. Throws when it has problems, as GraphRuntime does */
  run(graph: GraphData, options: GraphPreviewOptions = {}) {
    // Checked before anything is torn down, so a broken graph leaves the last one running
    const runtime = new GraphRuntime(graph, {
      // Whatever Self is once the world below is set up
      self: objectEntity(PREVIEW_SELF, () => this.self),
      find: (id) => {
        const object = this.effects.get(id)
        return object
          ? objectEntity(id, () => object.instance)
          : undefined
      },
      services: { particles: this.particles },
      log: options.log,
      onStep: options.onStep,
    })

    this.clear()
    if (options.selfEffect && getParticleNames().includes(options.selfEffect)) {
      const object = this.addEffect(PREVIEW_SELF, options.selfEffect, new Vector3(), false)
      this.self = object.instance
    }
    else {
      this.self = this.marker
      this.root.add(this.marker)
    }

    this.runtime = runtime
    runtime.start()
  }

  /** Fire `event` in the graph, as the game would: `keydown` with `{ code }`, a plugin's own... */
  trigger(event: string, payload: Record<string, GraphValue> = {}) {
    this.runtime?.trigger(event, payload)
  }

  /** What a Send Message node would send */
  message(name: string, value: GraphValue = 0) {
    this.runtime?.message(name, value)
  }

  /** Move time on: the graph, then the effects */
  update(delta: number) {
    this.runtime?.update(delta)
    for (const [id, object] of this.effects) {
      if (!object.garbageCollect)
        object.update(delta)
      if (object.garbageCollect)
        this.effects.delete(id)
    }
  }

  /** How many effects are out, Self's included */
  get effectCount(): number {
    return this.effects.size
  }

  private clear() {
    this.effects.forEach(object => object.destroy())
    this.effects.clear()
    this.marker.position.set(0, 0, 0)
    this.marker.rotation.set(0, 0, 0)
    this.marker.scale.set(1, 1, 1)
    this.marker.removeFromParent()
  }

  dispose() {
    this.clear()
    this.runtime = undefined
    this.marker.geometry.dispose()
    ;(this.marker.material as LineBasicMaterial).dispose()
  }
}
