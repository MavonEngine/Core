/** How an imported model is drawn with Auto LOD, wherever it is: placed as a Model, or painted as vegetation */
export interface ModelLodSettings {
  /** The most triangles the whole model draws, however close: its finest detail. 0 for the full model */
  maxTriangles: number
}

export const DEFAULT_MODEL_LOD_SETTINGS: ModelLodSettings = { maxTriangles: 0 }

/** A settings object from JSON, the defaults where it says nothing sensible */
export function modelLodSettingsFrom(value: unknown): ModelLodSettings {
  const raw = (value && typeof value === 'object'
    ? value
    : {}) as Record<string, unknown>
  return {
    maxTriangles: typeof raw.maxTriangles === 'number' && Number.isFinite(raw.maxTriangles) && raw.maxTriangles >= 1
      ? Math.round(raw.maxTriangles)
      : DEFAULT_MODEL_LOD_SETTINGS.maxTriangles,
  }
}
