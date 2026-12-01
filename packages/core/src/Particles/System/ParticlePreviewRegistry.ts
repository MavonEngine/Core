import type { Vector3 } from 'three'
import type { EmitterPreviewConfig } from './Emitter'
import type ParticleEffect from './ParticleEffect'

export interface ParticleRegistryEntry {
  preview: EmitterPreviewConfig
  spawn(position: Vector3): ParticleEffect
  /** Its icon in the editor's asset list: SVG markup (a 64 × 64 viewBox) or an image URL */
  icon?: string
}

const registry: Record<string, ParticleRegistryEntry> = {}
/** Register an effect by name. Effects register as their modules load, so this must not need the game yet */
export function registerParticle(name: string, entry: ParticleRegistryEntry) {
  registry[name] = entry
}

/** An effect's registry entry, by name */
export function getParticle(name: string): ParticleRegistryEntry | undefined {
  return registry[name]
}

export function getPreviewMap(): Record<string, EmitterPreviewConfig> {
  return Object.fromEntries(Object.entries(registry).map(([k, v]) => [k, v.preview]))
}

/** The names of the registered particle effects */
export function getParticleNames(): string[] {
  return Object.keys(registry)
}

/** A new effect of a registered kind at `position`, nothing else done with it. Null for a name that isn't one */
export function createParticleEffect(name: string, position: Vector3): ParticleEffect | null {
  return registry[name]?.spawn(position) ?? null
}

/** A new effect with an editor helper of its own, not part of the scene. Place a `ParticleEffect` scene object to save it */
export function spawnParticle(name: string, position: Vector3): ParticleEffect | null {
  const effect = createParticleEffect(name, position)
  if (effect) {
    effect.persistent = true
    effect.registerEditorHelper(position, name, effect)
    effect.emitters.forEach((e) => {
      e.mesh.name = name
      e.mesh.userData.editorHelper = effect.editorHelper
    })
  }
  return effect
}
