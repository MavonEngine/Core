/**
 * A mesh's cluster LOD hierarchy: its triangles split into clusters of about 128, then groups of
 * neighbouring clusters simplified to half and split again, level by level until one root is left. The finer clusters
 * and the coarser ones of a group cover the same surface with the same border, so any mix of levels that `selectClusters`
 * picks meets without cracks.
 *
 * It holds indices only: the simplifier keeps the mesh's own vertices, so the geometry's attributes and materials are
 * used as they are.
 */
export interface ClusterDag {
  /** The vertex count of the geometry it was built for, to tell a stale one */
  vertexCount: number
  /** The index count (or vertex count, when not indexed) of the geometry it was built for */
  sourceIndexCount: number
  /** Every cluster's triangles, one cluster after the other, as the geometry's vertex indices */
  indices: Uint32Array
  clusterCount: number
  /** Per cluster: where its triangles start in `indices` */
  indexStart: Uint32Array
  /** Per cluster: how many indices it has */
  indexCount: Uint32Array
  /** Per cluster: x, y, z, radius of the sphere its `error` is measured from, in the mesh's space */
  bounds: Float32Array
  /** Per cluster: how far (in the mesh's units) its surface may be from the full detail one. 0 at the finest level */
  error: Float32Array
  /** Per cluster: the sphere of the coarser group that replaces it. Its own sphere for a root */
  parentBounds: Float32Array
  /** Per cluster: the error of the coarser group that replaces it, Infinity for a root */
  parentError: Float32Array
  /** Per cluster: 0 for the finest, one more for each simplification */
  level: Uint8Array
}

/** The Auto LOD data of a model: one hierarchy per `Mesh` the model has, in traversal order; null for one left out */
export interface AutoLodData {
  meshes: (ClusterDag | null)[]
}

const MAGIC = 0x444F4C4D // 'MLOD', little endian
/** 2: built with pruning and the sloppy fallback, so older ones are built again */
const VERSION = 2
/** magic, version, mesh count */
const HEADER_WORDS = 3
/** present, vertexCount, sourceIndexCount, clusterCount, indexLength */
const MESH_HEADER_WORDS = 5

function meshWords(dag: ClusterDag): number {
  const n = dag.clusterCount
  // indices, indexStart, indexCount, bounds, error, parentBounds, parentError, level (bytes, padded to 4)
  return dag.indices.length + n * 2 + n * 4 + n + n * 4 + n + Math.ceil(n / 4)
}

/** The `.lod.bin` sidecar of a model: little endian, 4 byte aligned */
export function encodeAutoLod(data: AutoLodData): ArrayBuffer {
  let words = HEADER_WORDS
  for (const dag of data.meshes) {
    words += MESH_HEADER_WORDS + (dag
      ? meshWords(dag)
      : 0)
  }

  const buffer = new ArrayBuffer(words * 4)
  const u32 = new Uint32Array(buffer)
  const f32 = new Float32Array(buffer)
  const u8 = new Uint8Array(buffer)
  let at = 0
  u32[at++] = MAGIC
  u32[at++] = VERSION
  u32[at++] = data.meshes.length

  for (const dag of data.meshes) {
    if (!dag) {
      u32.fill(0, at, at + MESH_HEADER_WORDS)
      at += MESH_HEADER_WORDS
      continue
    }
    const n = dag.clusterCount
    u32[at++] = 1
    u32[at++] = dag.vertexCount
    u32[at++] = dag.sourceIndexCount
    u32[at++] = n
    u32[at++] = dag.indices.length
    u32.set(dag.indices, at)
    at += dag.indices.length
    u32.set(dag.indexStart, at)
    at += n
    u32.set(dag.indexCount, at)
    at += n
    f32.set(dag.bounds, at)
    at += n * 4
    f32.set(dag.error, at)
    at += n
    f32.set(dag.parentBounds, at)
    at += n * 4
    f32.set(dag.parentError, at)
    at += n
    u8.set(dag.level, at * 4)
    at += Math.ceil(n / 4)
  }
  return buffer
}

/** Reads a `.lod.bin` sidecar, throwing when it isn't one */
export function decodeAutoLod(buffer: ArrayBuffer): AutoLodData {
  if (buffer.byteLength < HEADER_WORDS * 4 || buffer.byteLength % 4 !== 0)
    throw new Error('Not an Auto LOD file')
  const u32 = new Uint32Array(buffer)
  if (u32[0] !== MAGIC)
    throw new Error('Not an Auto LOD file')
  if (u32[1] !== VERSION)
    throw new Error(`Auto LOD file version ${u32[1]}, expected ${VERSION}`)

  const words = u32.length
  let at = HEADER_WORDS
  const take = (count: number) => {
    if (at + count > words)
      throw new Error('Auto LOD file is cut short')
    const start = at
    at += count
    return start
  }

  const meshes: (ClusterDag | null)[] = []
  for (let m = 0, count = u32[2]!; m < count; m++) {
    const h = take(MESH_HEADER_WORDS)
    if (u32[h] === 0) {
      meshes.push(null)
      continue
    }
    const n = u32[h + 3]!
    const indexLength = u32[h + 4]!
    meshes.push({
      vertexCount: u32[h + 1]!,
      sourceIndexCount: u32[h + 2]!,
      clusterCount: n,
      indices: new Uint32Array(buffer, take(indexLength) * 4, indexLength),
      indexStart: new Uint32Array(buffer, take(n) * 4, n),
      indexCount: new Uint32Array(buffer, take(n) * 4, n),
      bounds: new Float32Array(buffer, take(n * 4) * 4, n * 4),
      error: new Float32Array(buffer, take(n) * 4, n),
      parentBounds: new Float32Array(buffer, take(n * 4) * 4, n * 4),
      parentError: new Float32Array(buffer, take(n) * 4, n),
      level: new Uint8Array(buffer, take(Math.ceil(n / 4)) * 4, n),
    })
  }
  return { meshes }
}
