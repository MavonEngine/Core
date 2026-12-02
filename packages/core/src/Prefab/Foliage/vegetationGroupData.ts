/*
 * Vegetation groups: models (gltfModel resources, e.g. plants and trees imported from Poly Haven or ambientCG) put
 * together to paint with the Vegetation brushes like grass, each with how it grows: how many, how large, on which
 * slopes, whether it bends in the wind, how far it's drawn. Saved in the project as `vegetation/<name>.vegetation.json`.
 * Painting a group grows its models in Foliage layers, which keep their own copy of the entries, so a game runs without
 * the files. Without imports, so the dev server can read the files too.
 */

export const VEGETATION_DIR = 'vegetation'
export const VEGETATION_FILE_SUFFIX = '.vegetation.json'
/** Group names: letters, digits, `-` and `_` */
export const VEGETATION_NAME_RE = /^[\w-]+$/

/** A model in a vegetation group, and how it grows */
export interface VegetationEntry {
  /** The gltfModel resource */
  model: string
  /**
   * The model's pieces (e.g. a pack of grass clumps) grow as plants of their own, each picked at random, rather than
   * the whole model as one. See modelPieces.ts
   */
  split: boolean
  /** Models per 100 m² where the painted density is full */
  countPer100m2: number
  /** Their size, times the model's, from the smallest to the largest */
  scale: [number, number]
  /** Turned about their up axis at random */
  randomYaw: boolean
  /** 0 stands up straight, 1 follows the ground's slope */
  alignToNormal: number
  /** Degrees: only on ground this steep */
  slope: [number, number]
  /** How far down into the ground they stand (m): hides a model's base on slopes */
  sink: number
  /** How much they bend in the wind: 0 not at all, about 0.5 – 1 a tree, more for soft plants */
  wind: number
  /** All of them out to here (m), a share of them past it */
  lodDistance: number
  /** Drawn out to here (m) */
  maxDistance: number
  castShadow: boolean
  receiveShadow: boolean
  /** Fewer triangles further away, from the model's Auto LOD clusters (see `LodCuts`) */
  autoLod?: boolean
  /** Auto LOD: how far away detail holds, 1 by default, 0.5 coarser at half the distance, 2 at twice it */
  lodScale?: number
  /** Auto LOD: the most pixels a coarser level may move the surface on screen, 1 by default */
  lodErrorPixels?: number
}

export interface VegetationGroup {
  version: 1
  kind: 'vegetation'
  name: string
  entries: VegetationEntry[]
}

/** `split`: grow the model's pieces as plants of their own */
export function defaultVegetationEntry(model: string, split = false): VegetationEntry {
  return {
    model,
    split,
    countPer100m2: 25,
    scale: [0.8, 1.2],
    randomYaw: true,
    alignToNormal: 0.3,
    slope: [0, 45],
    sink: 0.05,
    wind: 1,
    lodDistance: 40,
    maxDistance: 120,
    castShadow: true,
    receiveShadow: true,
  }
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, v))
    : fallback
}

function range(v: unknown, fallback: [number, number], min: number, max: number): [number, number] {
  if (!Array.isArray(v) || v.length !== 2)
    return [...fallback]
  const a = num(v[0], fallback[0], min, max)
  const b = num(v[1], fallback[1], min, max)
  return [
    Math.min(a, b),
    Math.max(a, b),
  ]
}

/** An entry from JSON, the defaults where it says nothing sensible, each setting in its range. Undefined without a model */
export function vegetationEntryFrom(value: unknown): VegetationEntry | undefined {
  if (!value || typeof value !== 'object')
    return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.model !== 'string' || !raw.model)
    return undefined
  const d = defaultVegetationEntry(raw.model)
  const maxDistance = num(raw.maxDistance, d.maxDistance, 5, 2000)
  return {
    model: raw.model,
    split: raw.split === true,
    countPer100m2: num(raw.countPer100m2, d.countPer100m2, 0, 5000),
    scale: range(raw.scale, d.scale, 0.01, 100),
    randomYaw: raw.randomYaw !== false,
    alignToNormal: num(raw.alignToNormal, d.alignToNormal, 0, 1),
    slope: range(raw.slope, d.slope, 0, 90),
    sink: num(raw.sink, d.sink, -10, 10),
    wind: num(raw.wind, d.wind, 0, 3),
    lodDistance: num(raw.lodDistance, d.lodDistance, 0, maxDistance),
    maxDistance,
    castShadow: raw.castShadow !== false,
    receiveShadow: raw.receiveShadow !== false,
    // Left out when off, so entries without it stay as they were
    ...(raw.autoLod === true
      ? { autoLod: true }
      : {}),
    // Left out at the default 1 too
    ...(num(raw.lodScale, 1, 0.05, 2) !== 1
      ? {
          lodScale: num(raw.lodScale, 1, 0.05, 2),
        }
      : {}),
    ...(num(raw.lodErrorPixels, 1, 0.25, 8) !== 1
      ? {
          lodErrorPixels: num(raw.lodErrorPixels, 1, 0.25, 8),
        }
      : {}),
  }
}

/** The entries of a list from JSON, those without a model left out */
export function vegetationEntriesFrom(value: unknown): VegetationEntry[] {
  return Array.isArray(value)
    ? value.flatMap((v) => {
        const entry = vegetationEntryFrom(v)
        return entry
          ? [entry]
          : []
      })
    : []
}

/** A group from a file's JSON. `name`: the file's, when it says none. Throws when it isn't a vegetation group */
export function parseVegetationGroup(raw: unknown, name?: string): VegetationGroup {
  const data = (raw && typeof raw === 'object'
    ? raw
    : {}) as Record<string, unknown>
  if (data.kind !== undefined && data.kind !== 'vegetation')
    throw new Error(`Not a vegetation group (kind "${String(data.kind)}")`)
  const groupName = typeof data.name === 'string' && data.name
    ? data.name
    : name
  if (!groupName)
    throw new Error('A vegetation group needs a name')
  return {
    version: 1,
    kind: 'vegetation',
    name: groupName,
    entries: vegetationEntriesFrom(data.entries),
  }
}
