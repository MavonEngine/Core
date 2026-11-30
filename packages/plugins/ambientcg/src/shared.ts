import type { GraphData } from '@mavonengine/core/Graph/types'
import type { Asset } from '@mavonengine/core/Types/Asset'

/*
 * What the client and dev entries share: how an import is recorded in mavonengine.json, the resource names and URLs it
 * gets, and the material graph made for it. No Node or browser APIs here.
 */

export const PACKAGE = '@mavonengine/ambientcg'

/** Sent with every request to ambientCG, so they can tell what is calling their API */
export const USER_AGENT = 'MavonEngine-AmbientCG/0.0.1 (+https://github.com/MavonEngine/Core)'

export const API_BASE = 'https://ambientcg.com/api/v2'

/**
 * The only hosts files are downloaded from. A download link points at ambientcg.com, which redirects to its storage
 * host: every hop is checked, so a redirect anywhere else is turned away
 */
export const DOWNLOAD_HOSTS = ['ambientcg.com', 'acg-download.struffelproductions.com']

export const THUMBNAIL_BASE = 'https://acg-media.struffelproductions.com/file/ambientCG-Web/media/thumbnail/256-PNG'

/** The kinds the panel browses and imports */
export type AssetKind = 'materials' | 'hdris'
export const ASSET_KINDS: AssetKind[] = ['materials', 'hdris']

/** ambientCG's name of each kind, its `type` in the API */
export const API_TYPES: Record<AssetKind, string> = {
  materials: 'Material',
  hdris: 'HDRI',
}

export const RESOLUTIONS = ['1K', '2K', '4K', '8K'] as const
export type Resolution = typeof RESOLUTIONS[number]

/** ambientCG ids are letters and digits, e.g. `Concrete049` or `PavingStones138A`. Also safe as file and graph names */
export const ID_RE = /^\w{1,80}$/

/** An asset in ambientCG's list, the part the panel uses */
export interface AmbientCgAsset {
  id: string
  name: string
  category: string
  tags: string[]
  /** The maps a material has, as ambientCG names them: color, normal, roughness, ambient-occlusion… */
  maps: string[]
  downloads: number
  released: string
}

/**
 * The maps an import takes out of the download, by the suffix of their file name in it. ambientCG ships each map as its
 * own image, so unlike Poly Haven's ARM map these are sampled one by one
 */
export const MATERIAL_MAPS = {
  /** Base color, sRGB */
  color: 'Color',
  /** OpenGL normal map, which three expects. The DirectX one is left out */
  normal: 'NormalGL',
  roughness: 'Roughness',
  metalness: 'Metalness',
  ao: 'AmbientOcclusion',
  /** Height, 0 to 1, for the position offset. Off until the graph's `displacement` parameter is raised */
  displacement: 'Displacement',
  /** Cut-outs, for leaves, fences, fabric */
  opacity: 'Opacity',
  /** sRGB, black where nothing glows */
  emission: 'Emission',
} as const
export type MaterialMap = keyof typeof MATERIAL_MAPS

/** The maps that hold colors, which load as sRGB. The rest are data */
export const SRGB_MAPS: MaterialMap[] = ['color', 'emission']

/** What an import added to the project, kept under `imported` in the plugin's options in mavonengine.json */
export interface ImportedAsset {
  id: string
  kind: AssetKind
  name: string
  resolution: Resolution
  /**
   * Each file the game loads, relative to the plugin's files directory: one per map for a material, the .exr for an
   * HDRI. Imports from before that are URL paths into the public directory, starting with /
   */
  files: Partial<Record<MaterialMap | 'hdr', string>>
  /** The material graph made for a material */
  graph?: string
}

export interface AmbientCgOptions {
  imported?: ImportedAsset[]
}

/**
 * The imports recorded in the options, leaving out entries that don't look like one. Entries without a kind are
 * materials, imported before there were HDRIs
 */
export function importedAssets(options: Record<string, unknown>): ImportedAsset[] {
  const list = (options as AmbientCgOptions).imported
  if (!Array.isArray(list))
    return []
  return list
    .filter(entry => entry
      && typeof entry === 'object'
      && typeof entry.id === 'string'
      && ID_RE.test(entry.id)
      && (entry.kind === undefined || ASSET_KINDS.includes(entry.kind))
      && entry.files
      && typeof entry.files === 'object')
    .map(entry => entry.kind
      ? entry
      : { ...entry, kind: 'materials' as const })
}

/** Resource name of a map, e.g. `ambientcg_Concrete049_color`: what a Texture node picks */
export function textureResource(id: string, map: MaterialMap): string {
  return `ambientcg_${id}_${map}`
}

/** Resource name of an HDRI: what the scene's environment picks */
export function hdriResource(id: string): string {
  return `ambientcg_${id}`
}

/** Name of the material graph made for an import */
export function graphName(id: string): string {
  return `ambientcg_${id}`
}

/**
 * The resources the game loads for the imports. `url` turns a path in the files directory into the URL it is served
 * at, `ctx.assetUrl`; paths from before, starting with /, are URLs already
 */
export function importedResources(imported: ImportedAsset[], url: (path: string) => string): Asset[] {
  const at = (path: string) => path.startsWith('/')
    ? path
    : url(path)
  return imported.flatMap((entry): Asset[] => {
    if (entry.kind === 'hdris') {
      return entry.files.hdr
        ? [
            {
              name: hdriResource(entry.id),
              type: 'hdrTexture',
              path: at(entry.files.hdr),
            },
          ]
        : []
    }
    return (Object.keys(MATERIAL_MAPS) as MaterialMap[]).flatMap(map => entry.files[map]
      ? [
          {
            name: textureResource(entry.id, map),
            type: 'texture' as const,
            path: at(entry.files[map]!),
          },
        ]
      : [])
  })
}

/**
 * A material graph for an import: each map sampled with tiled UVs. Color and emission straight into the output, the
 * red channel of the roughness, metalness, ambient occlusion and opacity maps into theirs, the normal map through the
 * Normal Map node, and the height map moving the surface along its normal. `tiling` repeats the texture.
 * `displacement` is how far a height of 1 moves the surface: 0 by default, since it needs a mesh with enough segments
 */
export function materialGraph(id: string, maps: MaterialMap[]): GraphData {
  const has = new Set(maps)
  const nodes: GraphData['nodes'] = [
    {
      id: 'uv_1',
      type: 'surface.uv',
      position: [-260, 0],
    },
    {
      id: 'tiling_1',
      type: 'input.parameter',
      position: [-260, 120],
      values: { name: 'tiling' },
    },
    {
      id: 'tiledUv_1',
      type: 'math.multiply',
      position: [20, 40],
    },
    {
      id: 'output',
      type: 'material.output',
      position: [1000, 0],
    },
  ]
  const edges: GraphData['edges'] = [
    {
      from: { node: 'uv_1', port: 'value' },
      to: { node: 'tiledUv_1', port: 'a' },
    },
    {
      from: { node: 'tiling_1', port: 'value' },
      to: { node: 'tiledUv_1', port: 'b' },
    },
  ]
  const parameters: GraphData['parameters'] = [
    { name: 'tiling', type: 'float', default: 1 },
  ]

  // The maps top to bottom, in the order they are listed
  let y = -240
  const sample = (map: MaterialMap) => {
    const node = `${map}_1`
    nodes.push({
      id: node,
      type: 'texture.sample',
      position: [300, y],
      values: {
        texture: textureResource(id, map),
      },
    })
    edges.push({
      from: { node: 'tiledUv_1', port: 'result' },
      to: { node, port: 'uv' },
    })
    y += 200
    return node
  }
  /** A grayscale map's red channel into `port` of the output, through a Split */
  const channel = (map: MaterialMap, port: string) => {
    const node = sample(map)
    const split = `${map}Split_1`
    nodes.push({
      id: split,
      type: 'vector.split',
      position: [640, y - 200],
    })
    edges.push(
      {
        from: { node, port: 'color' },
        to: { node: split, port: 'vector' },
      },
      {
        from: { node: split, port: 'x' },
        to: { node: 'output', port },
      },
    )
    return split
  }

  if (has.has('color')) {
    edges.push({
      from: {
        node: sample('color'),
        port: 'rgb',
      },
      to: { node: 'output', port: 'color' },
    })
  }
  if (has.has('roughness'))
    channel('roughness', 'roughness')
  if (has.has('metalness'))
    channel('metalness', 'metalness')
  if (has.has('ao'))
    channel('ao', 'ao')
  if (has.has('opacity'))
    channel('opacity', 'opacity')
  if (has.has('emission')) {
    edges.push({
      from: {
        node: sample('emission'),
        port: 'rgb',
      },
      to: { node: 'output', port: 'emissive' },
    })
  }
  if (has.has('normal')) {
    const node = sample('normal')
    nodes.push({
      id: 'normalMap_1',
      type: 'texture.normalMap',
      position: [640, y - 200],
    })
    edges.push(
      {
        from: { node, port: 'rgb' },
        to: { node: 'normalMap_1', port: 'color' },
      },
      {
        from: { node: 'normalMap_1', port: 'normal' },
        to: { node: 'output', port: 'normal' },
      },
    )
  }
  if (has.has('displacement')) {
    // Local normal × height × displacement, into the position offset
    const split = channel('displacement', 'positionOffset')
    // `channel` wired the height straight in: it goes through the multiplies instead
    edges.pop()
    const top = y - 200
    nodes.push(
      {
        id: 'dispAmount_1',
        type: 'input.parameter',
        position: [640, top + 120],
        values: { name: 'displacement' },
      },
      {
        id: 'dispHeight_1',
        type: 'math.multiply',
        position: [800, top + 40],
      },
      {
        id: 'normalLocal_1',
        type: 'surface.normalLocal',
        position: [800, top - 80],
      },
      {
        id: 'dispOffset_1',
        type: 'math.multiply',
        position: [900, top - 20],
      },
    )
    edges.push(
      {
        from: { node: split, port: 'x' },
        to: { node: 'dispHeight_1', port: 'a' },
      },
      {
        from: { node: 'dispAmount_1', port: 'value' },
        to: { node: 'dispHeight_1', port: 'b' },
      },
      {
        from: { node: 'normalLocal_1', port: 'value' },
        to: { node: 'dispOffset_1', port: 'a' },
      },
      {
        from: { node: 'dispHeight_1', port: 'result' },
        to: { node: 'dispOffset_1', port: 'b' },
      },
      {
        from: { node: 'dispOffset_1', port: 'result' },
        to: { node: 'output', port: 'positionOffset' },
      },
    )
    parameters.push({
      name: 'displacement',
      type: 'float',
      default: 0,
      min: 0,
      max: 1,
    })
  }

  return {
    version: 1,
    kind: 'material',
    name: graphName(id),
    nodes,
    edges,
    parameters,
  }
}

/** ambientCG's thumbnail of an asset, which the dev entry fetches once and keeps */
export function thumbnailUrl(id: string): string {
  return `${THUMBNAIL_BASE}/${id}.png`
}

/** Whether `asset` matches every word of `query` in its name, id, tags or categories */
export function matches(asset: AmbientCgAsset, query: string): boolean {
  const haystack = [
    asset.name,
    asset.id,
    asset.category,
    ...asset.tags,
  ].join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word))
}
