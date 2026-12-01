import { registerWorldPrefabs } from '@mavonengine/core/Prefab/registerWorldPrefabs'

/**
 * The prefabs that come with the engine, in case the game didn't register them yet (it does when it starts). Plugins
 * add theirs with `ctx.registerPrefab()`
 */
export function registerBuiltinPrefabs() {
  registerWorldPrefabs()
}
