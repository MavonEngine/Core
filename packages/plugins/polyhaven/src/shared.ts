import type { GraphData } from '@mavonengine/core/Graph/types'
import type { Asset } from '@mavonengine/core/Types/Asset'

/*
 * What the client and dev entries share: the kinds of assets, how an import is recorded in mavonengine.json, the
 * resource names and URLs it gets, and the material graph made for a texture. No Node or browser APIs here.
 */

export const PACKAGE = '@mavonengine/polyhaven'

/** Sent with every request to Poly Haven, which asks for a User-Agent naming the software (see their API terms) */
export const USER_AGENT = 'MavonEngine-PolyHaven/0.0.1 (+https://github.com/MavonEngine/Core)'

export const API_BASE = 'https://api.polyhaven.com'

/** The only host files are downloaded from: URLs come from the API's answers, so anything else is turned away */
export const DOWNLOAD_HOSTS = ['dl.polyhaven.org']

/** The kinds the panel browses and imports */
export type AssetKind = 'textures' | 'models' | 'hdris'
export const ASSET_KINDS: AssetKind[] = ['textures', 'models', 'hdris']

export const RESOLUTIONS = ['1k', '2k', '4k', '8k'] as const
export type Resolution = typeof RESOLUTIONS[number]

/** Poly Haven ids are lowercase words with underscores, e.g. `aerial_asphalt_01`. Also safe as file and graph names */
export const ID_RE = /^[a-z0-9_]{1,80}$/

/** An asset in Poly Haven's list, the part the panel uses */
export interface PolyHavenAsset {
  id: string
  name: string
  categories: string[]
  tags: string[]
  authors: string[]
  /** Largest side in pixels, for textures */
  maxResolution?: number
  downloads: number
  published: number
}

/** The texture maps an import downloads, by Poly Haven's file key */
export const TEXTURE_MAPS = {
  /** Base color, sRGB */
  diff: 'Diffuse',
  /** OpenGL normal map, which three expects */
  nor: 'nor_gl',
  /** Ambient occlusion, roughness and metalness in r, g and b */
  arm: 'arm',
  /** Height, 0 to 1, for the position offset. Off until the graph's `displacement` parameter is raised */
  disp: 'Displacement',
} as const
export type TextureMap = keyof typeof TEXTURE_MAPS

/** What an import added to the project, kept under `imported` in the plugin's options in mavonengine.json */
export interface ImportedAsset {
  id: string
  kind: AssetKind
  name: string
  resolution: Resolution
  /**
   * Each file the game loads, relative to the plugin's files directory: one per map for a texture, the .gltf for a
   * model, the .hdr for an HDRI. Imports from before that are URL paths into the public directory, starting with /
   */
  files: Partial<Record<TextureMap | 'gltf' | 'hdr', string>>
  /** The material graph made for a texture */
  graph?: string
}

export interface PolyHavenOptions {
  imported?: ImportedAsset[]
  /** Resolution the panel picks first. Default 1k */
  resolution?: Resolution
}

/** The imports recorded in the options, leaving out entries that don't look like one */
export function importedAssets(options: Record<string, unknown>): ImportedAsset[] {
  const list = (options as PolyHavenOptions).imported
  if (!Array.isArray(list))
    return []
  return list.filter(entry => entry
    && typeof entry === 'object'
    && typeof entry.id === 'string'
    && ID_RE.test(entry.id)
    && ASSET_KINDS.includes(entry.kind)
    && entry.files
    && typeof entry.files === 'object')
}

/** Resource name of a texture map, e.g. `polyhaven_rock_wall_diff`: what a Texture node picks */
export function textureResource(id: string, map: TextureMap): string {
  return `polyhaven_${id}_${map}`
}

/** Resource name of a model */
export function modelResource(id: string): string {
  return `polyhaven_${id}`
}

/** Resource name of an HDRI: what the scene's environment picks */
export function hdriResource(id: string): string {
  return `polyhaven_${id}`
}

/** Name of the material graph made for a texture */
export function graphName(id: string): string {
  return `polyhaven_${id}`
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
    if (entry.kind === 'models') {
      return entry.files.gltf
        ? [
            {
              name: modelResource(entry.id),
              type: 'gltfModel',
              path: at(entry.files.gltf),
            },
          ]
        : []
    }
    return (Object.keys(TEXTURE_MAPS) as TextureMap[]).flatMap(map => entry.files[map]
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
 * A material graph for an imported texture: its maps sampled with tiled UVs, base color into the color, ambient
 * occlusion, roughness and metalness out of the ARM map, the normal map through the Normal Map node, and the height map
 * moving the surface along its normal. `tiling` repeats the texture. `displacement` is how far a height of 1 moves the
 * surface: 0 by default, since it needs a mesh with enough segments to show it
 */
export function textureGraph(id: string, maps: TextureMap[]): GraphData {
  const has = new Set(maps)
  const sample = (map: TextureMap, y: number) => ({
    id: `${map}_1`,
    type: 'texture.sample',
    position: [300, y] as [number, number],
    values: {
      texture: textureResource(id, map),
    },
  })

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
      position: [960, 0],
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
  const uvInto = (node: string) => edges.push({
    from: { node: 'tiledUv_1', port: 'result' },
    to: { node, port: 'uv' },
  })

  if (has.has('diff')) {
    nodes.push(sample('diff', -120))
    uvInto('diff_1')
    edges.push({
      from: { node: 'diff_1', port: 'rgb' },
      to: { node: 'output', port: 'color' },
    })
  }
  if (has.has('arm')) {
    nodes.push(sample('arm', 120), {
      id: 'armSplit_1',
      type: 'vector.split',
      position: [640, 120],
    })
    uvInto('arm_1')
    edges.push(
      {
        from: { node: 'arm_1', port: 'color' },
        to: { node: 'armSplit_1', port: 'vector' },
      },
      {
        from: { node: 'armSplit_1', port: 'x' },
        to: { node: 'output', port: 'ao' },
      },
      {
        from: { node: 'armSplit_1', port: 'y' },
        to: { node: 'output', port: 'roughness' },
      },
      {
        from: { node: 'armSplit_1', port: 'z' },
        to: { node: 'output', port: 'metalness' },
      },
    )
  }
  if (has.has('nor')) {
    nodes.push(sample('nor', 360), {
      id: 'normalMap_1',
      type: 'texture.normalMap',
      position: [640, 360],
    })
    uvInto('nor_1')
    edges.push(
      {
        from: { node: 'nor_1', port: 'rgb' },
        to: { node: 'normalMap_1', port: 'color' },
      },
      {
        from: { node: 'normalMap_1', port: 'normal' },
        to: { node: 'output', port: 'normal' },
      },
    )
  }

  const parameters: GraphData['parameters'] = [
    { name: 'tiling', type: 'float', default: 1 },
  ]
  if (has.has('disp')) {
    // Local normal × height × displacement, into the position offset
    nodes.push(
      sample('disp', 600),
      {
        id: 'dispSplit_1',
        type: 'vector.split',
        position: [520, 600],
      },
      {
        id: 'displacement_1',
        type: 'input.parameter',
        position: [520, 720],
        values: { name: 'displacement' },
      },
      {
        id: 'dispHeight_1',
        type: 'math.multiply',
        position: [700, 640],
      },
      {
        id: 'normalLocal_1',
        type: 'surface.normalLocal',
        position: [700, 520],
      },
      {
        id: 'dispOffset_1',
        type: 'math.multiply',
        position: [840, 560],
      },
    )
    uvInto('disp_1')
    edges.push(
      {
        from: { node: 'disp_1', port: 'color' },
        to: { node: 'dispSplit_1', port: 'vector' },
      },
      {
        from: { node: 'dispSplit_1', port: 'x' },
        to: { node: 'dispHeight_1', port: 'a' },
      },
      {
        from: { node: 'displacement_1', port: 'value' },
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

/** Poly Haven's thumbnail of an asset, which the dev entry fetches once and keeps */
export function thumbnailUrl(id: string): string {
  return `https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=256&height=256`
}

/** Whether `asset` matches every word of `query` in its name, id, tags or categories */
export function matches(asset: PolyHavenAsset, query: string): boolean {
  const haystack = [
    asset.name,
    asset.id,
    ...asset.tags,
    ...asset.categories,
  ].join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word))
}
