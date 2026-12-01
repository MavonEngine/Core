import type { BufferGeometry, Mesh, Object3D } from 'three'
import type { ClusterDagSource } from './buildClusterDag'
import type { AutoLodData, ClusterDag } from './clusterDag'
import { AUTO_LOD_SAVE_PATH } from '../Plugins/types'
import { buildClusterDag } from './buildClusterDag'
import { decodeAutoLod, encodeAutoLod } from './clusterDag'

/** Meshes smaller than this draw as they are: too few triangles to gain anything */
const MIN_TRIANGLES = 1024

/** The `Mesh`es of a model, in the order its Auto LOD data lists them */
export function modelMeshes(root: Object3D): Mesh[] {
  const meshes: Mesh[] = []
  root.traverse((object) => {
    if ((object as Mesh).isMesh)
      meshes.push(object as Mesh)
  })
  return meshes
}

/**
 * Why Auto LOD leaves a mesh as it is, or undefined when it takes it. Like Nanite at first, it takes rigid triangle
 * meshes with one material only
 */
export function autoLodUnsupported(mesh: Mesh): string | undefined {
  const geometry = mesh.geometry
  if ((mesh as { isSkinnedMesh?: boolean }).isSkinnedMesh)
    return 'skinned'
  if ((mesh as { isInstancedMesh?: boolean }).isInstancedMesh || (mesh as { isBatchedMesh?: boolean }).isBatchedMesh)
    return 'instanced'
  if (Object.keys(geometry.morphAttributes).length)
    return 'has morph targets'
  if (Array.isArray(mesh.material) || geometry.groups.length > 1)
    return 'has several materials'
  const position = geometry.getAttribute('position')
  if (!position)
    return 'has no positions'
  if ((geometry.index?.count ?? position.count) / 3 < MIN_TRIANGLES)
    return 'is small'
  return undefined
}

/** A geometry's triangles as the cluster builder takes them, with its normals to keep close */
export function clusterDagSource(geometry: BufferGeometry): ClusterDagSource {
  const position = geometry.getAttribute('position')
  // getX and co. read interleaved and quantized attributes too
  const positions = new Float32Array(position.count * 3)
  for (let i = 0; i < position.count; i++) {
    positions[i * 3] = position.getX(i)
    positions[i * 3 + 1] = position.getY(i)
    positions[i * 3 + 2] = position.getZ(i)
  }
  const indices = geometry.index
    ? Uint32Array.from(geometry.index.array as ArrayLike<number>)
    : Uint32Array.from({ length: position.count }, (_, i) => i)

  const normal = geometry.getAttribute('normal')
  if (!normal)
    return { positions, indices }
  const normals = new Float32Array(normal.count * 3)
  for (let i = 0; i < normal.count; i++) {
    normals[i * 3] = normal.getX(i)
    normals[i * 3 + 1] = normal.getY(i)
    normals[i * 3 + 2] = normal.getZ(i)
  }
  return {
    positions,
    indices,
    attributes: normals,
    attributeStride: 3,
    attributeWeights: [0.5, 0.5, 0.5],
  }
}

/** Whether `dag` was built for `mesh`'s geometry as it is now */
function fits(dag: ClusterDag, mesh: Mesh): boolean {
  const position = mesh.geometry.getAttribute('position')
  return !!position
    && dag.vertexCount === position.count
    && dag.sourceIndexCount === (mesh.geometry.index?.count ?? position.count)
}

/** Whether `data` was built for these meshes */
export function autoLodFits(data: AutoLodData, meshes: Mesh[]): boolean {
  return data.meshes.length === meshes.length
    && data.meshes.every((dag, i) => !dag || fits(dag, meshes[i]!))
}

/** Builds the Auto LOD data of a model's meshes, giving the page a frame now and then */
export async function buildAutoLod(meshes: Mesh[], onProgress?: (done: number, total: number) => void): Promise<AutoLodData> {
  const data: AutoLodData = { meshes: [] }
  // Meshes may share a geometry: build it once
  const built = new Map<BufferGeometry, ClusterDag>()
  const yieldFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  for (const [i, mesh] of meshes.entries()) {
    onProgress?.(i, meshes.length)
    if (autoLodUnsupported(mesh)) {
      data.meshes.push(null)
      continue
    }
    let dag = built.get(mesh.geometry)
    if (!dag) {
      dag = await buildClusterDag(clusterDagSource(mesh.geometry), { yield: yieldFrame })
      built.set(mesh.geometry, dag)
    }
    data.meshes.push(dag)
  }
  onProgress?.(meshes.length, meshes.length)
  return data
}

/** Where a model's Auto LOD data is, next to it */
export function autoLodUrl(modelPath: string): string {
  return `${modelPath}.lod.bin`
}

async function fetchAutoLod(modelPath: string): Promise<AutoLodData | undefined> {
  try {
    const res = await fetch(autoLodUrl(modelPath))
    // A dev server answers a missing file with the page
    if (!res.ok || res.headers.get('content-type')?.includes('text/html'))
      return undefined
    return decodeAutoLod(await res.arrayBuffer())
  }
  catch {
    return undefined
  }
}

/** Saves a model's Auto LOD data next to it, through the dev server. Resolves to whether it did */
export async function saveAutoLod(modelPath: string, data: AutoLodData): Promise<boolean> {
  try {
    const res = await fetch(`${AUTO_LOD_SAVE_PATH}?model=${encodeURIComponent(modelPath)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: encodeAutoLod(data),
    })
    return res.ok
  }
  catch {
    return false
  }
}

const loading = new WeakMap<Object3D, Promise<AutoLodData>>()

/**
 * A model's Auto LOD data: its `.lod.bin` next to it when that fits the model, built otherwise (and saved next to it
 * when a dev server takes it, so it's built once). `root` is the loaded model's scene, which it's loaded once for:
 * its clones list the same meshes.
 */
export function loadAutoLod(modelPath: string | undefined, root: Object3D, onProgress?: (done: number, total: number) => void): Promise<AutoLodData> {
  const key = root
  let promise = loading.get(key)
  if (!promise) {
    promise = (async () => {
      const meshes = modelMeshes(root)
      const saved = modelPath
        ? await fetchAutoLod(modelPath)
        : undefined
      if (saved && autoLodFits(saved, meshes))
        return saved

      const data = await buildAutoLod(meshes, onProgress)
      // The dev server logs the save
      if (modelPath && !await saveAutoLod(modelPath, data))
        console.warn(`Auto LOD: built the clusters of ${modelPath} while loading. Run it on the dev server once to save ${autoLodUrl(modelPath)} with it`)
      return data
    })()
    // Let a failed one try again
    promise.catch(() => loading.delete(key))
    loading.set(key, promise)
  }
  return promise
}
