import type { DataTexture, Texture } from 'three'
import type { Node } from 'three/webgpu'
import type { Float, Vec3 } from '../Shaders/Nodes/types'
import type { TerrainLayer } from './terrainData'
import { Color } from 'three'
import { dot, float, normalize, normalView, pow, texture, uniform, uv, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import Game from '../Game'
import { compileMaterialGraph } from '../Graph/Material/compileMaterialGraph'
import { materialGraphs } from '../Graph/Material/MaterialGraphs'
import { graphFloat, graphVec3 } from '../Graph/Material/tslNodes'
import { terrainSurfaceEffects } from './terrainSurface'

/*
 * A terrain's material: each layer's material graph compiled on its own (with the layer's tiling), mixed by the
 * splatmaps' weights. With blend sharpness each layer's brightness acts as its height, so a brighter layer (stones)
 * shows through a darker one (dirt) where both are painted.
 */

/** The terrain's colour when it has no layers */
const BARE_COLOR = 0x4A7C59

/** Uniforms of a terrain material, changed without building it again */
export interface TerrainMaterialUniforms {
  blendSharpness: { value: number }
}

/** A layer's material nodes, of whatever type its graph gave them: converted where they are mixed */
interface LayerNodes {
  color: Node
  roughness: Node
  metalness: Node
  normal?: Node
}

function resourceTexture(name: string): Texture | undefined {
  const item = Game.instance().resources.items[name] as unknown
  return item && (item as Texture).isTexture
    ? item as Texture
    : undefined
}

/** One layer's graph as TSL nodes, with its tiling. A graph that can't be loaded shows magenta */
async function layerNodes(layer: TerrainLayer): Promise<LayerNodes> {
  try {
    // Loads the graph's subgraphs and waits for the resources the textures come from
    await materialGraphs.load(layer.graph)
    const graph = await materialGraphs.graph(layer.graph)
    const compiled = compileMaterialGraph(graph, {
      textures: resourceTexture,
      parameters: { tiling: layer.tiling },
    })
    const m = compiled.material
    const nodes = {
      color: m.colorNode ?? vec3(1, 1, 1),
      roughness: m.roughnessNode ?? float(1),
      metalness: m.metalnessNode ?? float(0),
      normal: m.normalNode ?? undefined,
    }
    // Only its nodes are used
    m.dispose()
    return nodes
  }
  catch (err) {
    Game.instance().logger?.warn(`Terrain layer "${layer.graph}": ${(err as Error).message}`)
    return {
      color: vec3(1, 0, 1),
      roughness: float(1),
      metalness: float(0),
    }
  }
}

/**
 * Build the material for `layers` over the splatmaps. Resolves once every layer's graph is compiled
 */
export async function buildTerrainMaterial(layers: TerrainLayer[], splatTextures: DataTexture[], uniforms: TerrainMaterialUniforms): Promise<MeshStandardNodeMaterial> {
  const material = new MeshStandardNodeMaterial({ color: BARE_COLOR, roughness: 1, metalness: 0 })
  material.name = 'Terrain'
  if (!layers.length) {
    const bare = new Color(BARE_COLOR)
    applySurfaceEffects(material, vec3(bare.r, bare.g, bare.b), float(1))
    return material
  }

  const nodes = await Promise.all(layers.map(layerNodes))
  const splat = splatTextures.map(map => texture(map, uv()))
  const sharpness = uniform(uniforms.blendSharpness.value)
  uniforms.blendSharpness = sharpness as unknown as { value: number }

  // Weight of each layer, sharpened by its brightness: w * (brightness + a little) ^ (sharpness * 8)
  const luminance = vec3(0.2126, 0.7152, 0.0722)
  const weights = nodes.map((layer, i): Float => {
    const channel = splat[i >> 2]?.[(['r', 'g', 'b', 'a'] as const)[i & 3]] ?? float(0)
    const height = dot(graphVec3(layer.color), luminance).add(0.05)
    return channel.mul(pow(height, sharpness.mul(8)))
  })
  const total = weights.reduce((sum: Float, w) => sum.add(w), float(0)).max(1e-5)
  const mixedFloat = (pick: (layer: LayerNodes) => Float) => nodes
    .map((layer, i) => pick(layer).mul(weights[i]))
    .reduce((sum, v) => sum.add(v))
    .div(total)
  const mixedVec3 = (pick: (layer: LayerNodes) => Vec3) => nodes
    .map((layer, i) => pick(layer).mul(weights[i]))
    .reduce((sum, v) => sum.add(v))
    .div(total)

  applySurfaceEffects(material, mixedVec3(layer => graphVec3(layer.color)), mixedFloat(layer => graphFloat(layer.roughness)))
  material.metalnessNode = mixedFloat(layer => graphFloat(layer.metalness))
  if (nodes.some(layer => layer.normal)) {
    material.normalNode = normalize(mixedVec3(layer => layer.normal
      ? graphVec3(layer.normal)
      : normalView))
  }
  return material
}

/** The colour and roughness through the scene's terrain surface effects (terrainSurface), onto `material` */
function applySurfaceEffects(material: MeshStandardNodeMaterial, color: Vec3, roughness: Float) {
  let surface = { color, roughness }
  for (const effect of terrainSurfaceEffects())
    surface = effect.apply(surface)
  material.colorNode = surface.color
  material.roughnessNode = surface.roughness
}
