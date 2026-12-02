import type { ModelLodSettings } from './modelLodSettingsData'
import Game from '../Game'
import { AUTO_LOD_SAVE_PATH } from '../Plugins/types'
import { DEFAULT_MODEL_LOD_SETTINGS as DEFAULTS, modelLodSettingsFrom } from './modelLodSettingsData'

export type { ModelLodSettings } from './modelLodSettingsData'
export { modelLodSettingsFrom } from './modelLodSettingsData'

const settings = new Map<string, ModelLodSettings>()
const loading = new Map<string, Promise<ModelLodSettings>>()
const listeners = new Set<(resource: string) => void>()

/** Where a model's settings are, next to it */
export function modelLodSettingsUrl(modelPath: string): string {
  return `${modelPath}.lod.json`
}

function modelPath(resource: string): string | undefined {
  const source = Game.instance().resources.sources.find(s => s.name === resource)
  return source && [source.path].flat()[0]
}

/** A model's settings as they are now: the defaults until `loadModelLodSettings()` has read them */
export function modelLodSettings(resource: string): ModelLodSettings {
  return settings.get(resource) ?? DEFAULTS
}

/** Reads a model's settings from the `.lod.json` next to it, once */
export function loadModelLodSettings(resource: string): Promise<ModelLodSettings> {
  let promise = loading.get(resource)
  if (!promise) {
    promise = (async () => {
      const path = modelPath(resource)
      let read = DEFAULTS
      if (path) {
        try {
          const res = await fetch(modelLodSettingsUrl(path))
          // A dev server answers a missing file with the page
          if (res.ok && !res.headers.get('content-type')?.includes('text/html'))
            read = modelLodSettingsFrom(await res.json())
        }
        catch {
          // None yet
        }
      }
      // Changed meanwhile: that stays
      if (!settings.has(resource))
        settings.set(resource, read)
      return settings.get(resource)!
    })()
    loading.set(resource, promise)
  }
  return promise
}

const saving = new Map<string, ReturnType<typeof setTimeout>>()
/** Milliseconds a change waits for the next before it's saved, e.g. while a slider is dragged */
const SAVE_DELAY = 400

/** Changes a model's settings everywhere it's drawn, and saves them next to it through the dev server */
export function setModelLodSettings(resource: string, changes: Partial<ModelLodSettings>): void {
  const next = modelLodSettingsFrom({
    ...modelLodSettings(resource),
    ...changes,
  })
  settings.set(resource, next)
  loading.set(resource, Promise.resolve(next))
  for (const listener of listeners)
    listener(resource)

  const path = modelPath(resource)
  if (!path)
    return
  clearTimeout(saving.get(resource))
  saving.set(resource, setTimeout(() => {
    saving.delete(resource)
    fetch(`${AUTO_LOD_SAVE_PATH}?model=${encodeURIComponent(path)}&settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(modelLodSettings(resource)),
    }).then((res) => {
      if (!res.ok)
        console.warn(`Auto LOD: could not save ${modelLodSettingsUrl(path)} (${res.status})`)
    }, () => console.warn(`Auto LOD: could not save ${modelLodSettingsUrl(path)}: no dev server`))
  }, SAVE_DELAY))
}

/** Calls `listener` with the model's resource name when its settings change. Returns a function that stops it */
export function onModelLodSettings(listener: (resource: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
