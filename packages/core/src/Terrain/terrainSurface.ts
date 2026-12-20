import type { Float, Vec3 } from '../Shaders/Nodes/types'

/*
 * Effects on every terrain's surface from other things in the scene, e.g. Water wetting the ground its waves wash over.
 * Each takes the terrain material's colour and roughness and gives them back changed. Terrains build their material
 * again when one comes or goes, so a scene without any pays nothing.
 */

/** A terrain material's colour and roughness */
export interface TerrainSurface {
  color: Vec3
  roughness: Float
}

export interface TerrainSurfaceEffect {
  /** Unique: registering the same id again replaces it */
  id: string
  apply(surface: TerrainSurface): TerrainSurface
}

const effects = new Map<string, TerrainSurfaceEffect>()
const listeners = new Set<() => void>()

export function registerTerrainSurfaceEffect(effect: TerrainSurfaceEffect): () => void {
  effects.set(effect.id, effect)
  listeners.forEach(listener => listener())
  return () => {
    if (effects.get(effect.id) !== effect)
      return
    effects.delete(effect.id)
    listeners.forEach(listener => listener())
  }
}

export function terrainSurfaceEffects(): TerrainSurfaceEffect[] {
  return [
    ...effects.values(),
  ]
}

/** Called when effects come or go. Returns its removal */
export function subscribeTerrainSurfaceEffects(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
