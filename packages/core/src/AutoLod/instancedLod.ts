import type { BufferGeometry, Object3D } from 'three'
import type { AutoLodData, ClusterDag } from './clusterDag'
import { PerspectiveCamera } from 'three'
import Game from '../Game'
import { autoLodFits, loadAutoLod, modelMeshes } from './autoLodModel'
import { LodCuts } from './lodCuts'
import { loadModelLodSettings } from './modelLodSettings'

/** The most pixels instanced Auto LOD (vegetation) lets the surface move on screen */
export const INSTANCED_LOD_PIXELS = 1

/** Detail caps kept per geometry: dragging a slider makes many, and the ones dropped are freed when collected */
const CAPS_KEPT = 4

/** A model's Auto LOD clusters, cut into levels of detail for drawing it instanced */
export class ModelLod {
  /** The triangles of the meshes Auto LOD takes, all together */
  readonly triangles: number
  private dags = new Map<BufferGeometry, ClusterDag>()
  private made = new Map<BufferGeometry, Map<number, LodCuts>>()

  constructor(meshes: { geometry: BufferGeometry }[], data: AutoLodData) {
    let triangles = 0
    data.meshes.forEach((dag, i) => {
      if (!dag)
        return
      triangles += dag.sourceIndexCount / 3
      this.dags.set(meshes[i]!.geometry, dag)
    })
    this.triangles = triangles
  }

  /**
   * A geometry's levels of detail, the finest with its share of `maxTriangles` for the whole model (0 for no cap).
   * Undefined for a geometry Auto LOD leaves as it is (small, skinned...)
   */
  cuts(geometry: BufferGeometry, maxTriangles = 0): LodCuts | undefined {
    const dag = this.dags.get(geometry)
    if (!dag)
      return undefined
    const cap = maxTriangles > 0 && maxTriangles < this.triangles
      ? Math.max(1, Math.round(maxTriangles * dag.sourceIndexCount / 3 / this.triangles))
      : 0
    let caps = this.made.get(geometry)
    if (!caps) {
      caps = new Map()
      this.made.set(geometry, caps)
    }
    let cuts = caps.get(cap)
    if (cuts) {
      // Most recently used last
      caps.delete(cap)
    }
    else {
      cuts = new LodCuts(geometry, dag, cap)
      if (caps.size >= CAPS_KEPT)
        caps.delete(caps.keys().next().value!)
    }
    caps.set(cap, cuts)
    return cuts
  }
}

const lodOf = new WeakMap<Object3D, Promise<ModelLod>>()

/**
 * A model's levels of detail for drawing it instanced (vegetation): from its Auto LOD clusters, loaded or built like
 * a Model's (see `loadAutoLod()`). Loaded once per model. Undefined while the model isn't loaded
 */
export function loadModelLod(resource: string): Promise<ModelLod> | undefined {
  const game = Game.instance()
  const scene = (game.resources.items[resource] as { scene?: Object3D } | undefined)?.scene
  if (!scene)
    return undefined
  let promise = lodOf.get(scene)
  if (!promise) {
    const source = game.resources.sources.find(s => s.name === resource)
    const path = source && [source.path].flat()[0]
    // The settings too, so the cap is known once the levels are
    promise = Promise.all([
      loadAutoLod(path, scene),
      loadModelLodSettings(resource),
    ]).then(([data]) => {
      const meshes = modelMeshes(scene)
      return new ModelLod(meshes, autoLodFits(data, meshes)
        ? data
        : { meshes: [] })
    })
    promise.catch((err) => {
      lodOf.delete(scene)
      console.error(`Auto LOD of ${resource} failed:`, err)
    })
    lodOf.set(scene, promise)
  }
  return promise
}

/** Screen pixels a world unit covers 1 m in front of the game's camera */
export function cameraPixelsPerUnit(): number {
  const game = Game.instance()
  const camera = game.camera.instance
  const fov = camera instanceof PerspectiveCamera
    ? camera.fov
    : 50
  const zoom = camera instanceof PerspectiveCamera
    ? camera.zoom
    : 1
  return game.sizes.height * zoom / (2 * Math.tan(fov * Math.PI / 360))
}

/**
 * The most error (in a mesh's own units) a level may have to be drawn `distance` away, at `scale` times the mesh's
 * size, and still move the surface at most `pixels` on screen
 */
export function allowedLodError(distance: number, scale: number, pixelsPerUnit: number, pixels = INSTANCED_LOD_PIXELS): number {
  return pixels * Math.max(distance, 0) / pixelsPerUnit / Math.max(scale, 1e-6)
}
