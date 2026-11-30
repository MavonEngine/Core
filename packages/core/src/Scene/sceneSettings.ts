import type { Scene, Texture } from 'three'
import type { SceneSettings } from './types'
import { Color, FogExp2, MathUtils } from 'three'

/** The environment map a scene's settings name, when it is loaded and is a texture */
export function environmentTexture(settings: SceneSettings, items: Record<string, unknown>): Texture | undefined {
  const name = settings.environment?.resource
  const item = name
    ? items[name] as Texture | undefined
    : undefined
  return item && (item as { isTexture?: boolean }).isTexture
    ? item
    : undefined
}

/**
 * Apply a scene file's settings to the three scene: background color, fog and environment map. `applied` is the
 * environment map these settings put there last time, which is taken away again when they no longer name one; one a game
 * set itself is left alone. Returns the environment map now applied.
 */
export function applySceneSettings(scene: Scene, settings: SceneSettings, items: Record<string, unknown>, applied?: Texture): Texture | undefined {
  const map = environmentTexture(settings, items)
  const environment = settings.environment

  if (map && environment) {
    const intensity = environment.intensity ?? 1
    const rotation = MathUtils.degToRad(environment.rotation ?? 0)
    scene.environment = map
    scene.environmentIntensity = intensity
    scene.environmentRotation.set(0, rotation, 0)
    if (environment.background) {
      scene.background = map
      scene.backgroundIntensity = intensity
      scene.backgroundBlurriness = environment.blur ?? 0
      scene.backgroundRotation.set(0, rotation, 0)
    }
  }
  else if (applied && scene.environment === applied) {
    scene.environment = null
  }

  if (!(map && environment?.background)) {
    if (settings.background)
      scene.background = new Color(settings.background)
    else if (scene.background instanceof Color || (applied && scene.background === applied))
      scene.background = null
  }

  scene.fog = settings.fog
    ? new FogExp2(settings.fog.color, settings.fog.density)
    : null

  return map
}
