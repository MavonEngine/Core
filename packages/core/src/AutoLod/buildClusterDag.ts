import type { ClusterDag } from './clusterDag'
import { MeshoptClusterizer, MeshoptSimplifier } from 'meshoptimizer'

/** The triangles to build a `ClusterDag` from */
export interface ClusterDagSource {
  /** x, y, z per vertex */
  positions: Float32Array
  /** Three per triangle */
  indices: Uint32Array
  /** What else the simplifier should keep close (e.g. normals), `attributeStride` floats per vertex */
  attributes?: Float32Array
  attributeStride?: number
  /** How much each of the `attributeStride` floats matters next to the position */
  attributeWeights?: number[]
}

export interface ClusterDagOptions {
  /** The most triangles in a cluster */
  maxTriangles?: number
  /** The most vertices in a cluster, up to 256 */
  maxVertices?: number
  /** How many clusters are simplified together */
  groupSize?: number
  /** Called now and then while it builds, e.g. to give the page a frame */
  yield?(): Promise<void> | void
}

interface Sphere {
  x: number
  y: number
  z: number
  r: number
}

interface Cluster {
  /** Three per triangle, the source's vertex indices */
  indices: Uint32Array
  sphere: Sphere
  error: number
  level: number
  parentSphere?: Sphere
  parentError: number
}

/** A group must lose more than this much of its triangles to count as simplified */
const MIN_REDUCTION = 0.85
const FLT_MAX = 3.4e38
/** The errors pruning may cause, as fractions of the group's size, tried in turn until one simplifies it */
const PRUNE_ERRORS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5]

export async function buildClusterDag(source: ClusterDagSource, options: ClusterDagOptions = {}): Promise<ClusterDag> {
  const maxTriangles = options.maxTriangles ?? 128
  const maxVertices = options.maxVertices ?? 192
  const groupSize = options.groupSize ?? 4
  await Promise.all([MeshoptClusterizer.ready, MeshoptSimplifier.ready])

  const { positions, indices } = source
  const vertexCount = positions.length / 3
  const stride = source.attributes
    ? (source.attributeStride ?? 0)
    : 0
  const weights: number[] = stride
    ? (source.attributeWeights ?? Array.from<number>({ length: stride }).fill(1))
    : []
  // Vertices at the same position (UV and normal seams) are one, for neighbours and for locking borders
  const remap = MeshoptSimplifier.generatePositionRemap(positions, 3)

  /** The vertices `global` uses, as a small mesh of their own: the WASM side copies all the vertices on every call */
  const compact = (global: Uint32Array) => {
    const toLocal = new Map<number, number>()
    const local = new Uint32Array(global.length)
    const vertices: number[] = []
    for (let i = 0; i < global.length; i++) {
      const v = global[i]!
      let l = toLocal.get(v)
      if (l === undefined) {
        l = vertices.length
        toLocal.set(v, l)
        vertices.push(v)
      }
      local[i] = l
    }
    const localPositions = new Float32Array(vertices.length * 3)
    for (let i = 0; i < vertices.length; i++)
      localPositions.set(positions.subarray(vertices[i]! * 3, vertices[i]! * 3 + 3), i * 3)
    return { local, vertices, positions: localPositions }
  }

  /** Splits triangles into clusters. Without a sphere, each gets its own bounds and no error (the finest level) */
  const clusterize = (global: Uint32Array, level: number, sphere?: Sphere, error = 0): Cluster[] => {
    if (global.length === 0)
      return []
    const mesh = compact(global)
    const buffers = MeshoptClusterizer.buildMeshlets(mesh.local, mesh.positions, 3, maxVertices, maxTriangles)
    const clusters: Cluster[] = []
    for (let m = 0; m < buffers.meshletCount; m++) {
      const meshlet = MeshoptClusterizer.extractMeshlet(buffers, m)
      const local = new Uint32Array(meshlet.triangles.length)
      const out = new Uint32Array(meshlet.triangles.length)
      for (let k = 0; k < local.length; k++) {
        local[k] = meshlet.vertices[meshlet.triangles[k]!]!
        out[k] = mesh.vertices[local[k]!]!
      }
      let own = sphere
      if (!own) {
        const b = MeshoptClusterizer.computeClusterBounds(local, mesh.positions, 3)
        own = {
          x: b.centerX,
          y: b.centerY,
          z: b.centerZ,
          r: b.radius,
        }
      }
      clusters.push({
        indices: out,
        sphere: own,
        error,
        level,
        parentError: Infinity,
      })
    }
    return clusters
  }

  const done: Cluster[] = []
  let pending = clusterize(indices, 0)
  let last = performance.now()

  while (pending.length > 1) {
    const groups = partition(pending, groupSize, remap, vertexCount)

    // A vertex two groups share stays where it is, so the groups' simplified and full borders match
    const owner = new Int32Array(vertexCount).fill(-1)
    const locked = new Uint8Array(vertexCount)
    groups.forEach((group, g) => {
      for (const c of group) {
        for (const v of pending[c]!.indices) {
          const r = remap[v]!
          if (owner[r] === -1)
            owner[r] = g
          else if (owner[r] !== g)
            locked[r] = 1
        }
      }
    })

    const next: Cluster[] = []
    let simplifiedAny = false
    for (const group of groups) {
      const children = group.map(c => pending[c]!)
      let length = 0
      for (const child of children)
        length += child.indices.length
      const merged = new Uint32Array(length)
      let at = 0
      for (const child of children) {
        merged.set(child.indices, at)
        at += child.indices.length
      }

      const mesh = compact(merged)
      const lock = new Uint8Array(mesh.vertices.length)
      const attributes = new Float32Array(mesh.vertices.length * stride)
      for (let i = 0; i < mesh.vertices.length; i++) {
        const v = mesh.vertices[i]!
        lock[i] = locked[remap[v]!]!
        if (stride)
          attributes.set(source.attributes!.subarray(v * stride, v * stride + stride), i * stride)
      }

      const target = Math.floor(merged.length / 6) * 3
      const simplify = (maxError: number, prune: boolean) => MeshoptSimplifier.simplifyWithAttributes(
        mesh.local,
        mesh.positions,
        3,
        attributes,
        stride,
        weights,
        lock,
        target,
        maxError,
        prune
          ? ['ErrorAbsolute', 'Prune']
          : ['ErrorAbsolute'],
      )
      let [simplified, simplifyError] = simplify(FLT_MAX, false)

      if (simplified.length > merged.length * MIN_REDUCTION) {
        // Loose pieces (leaf cards, bolts) can't be collapsed into their neighbours, only removed whole. Pruning
        // removes every piece under the error allowed, whatever the target, so allow a little more each try:
        // otherwise all the leaves go in one step
        const size = MeshoptSimplifier.getScale(mesh.positions, 3)
        for (const fraction of PRUNE_ERRORS) {
          const [pruned, pruneError] = simplify(size * fraction, true)
          if (pruned.length <= merged.length * MIN_REDUCTION) {
            simplified = pruned
            simplifyError = pruneError
            break
          }
        }
      }

      if (simplified.length > merged.length * MIN_REDUCTION) {
        // Edge collapses got stuck: merge vertices on a grid instead. Cruder, but it always reduces, and locked
        // vertices stay put so the borders still match
        const [sloppy, relativeError] = MeshoptSimplifier.simplifySloppy(mesh.local, mesh.positions, 3, lock, target, FLT_MAX)
        if (sloppy.length <= merged.length * MIN_REDUCTION) {
          simplified = sloppy
          simplifyError = relativeError * MeshoptSimplifier.getScale(mesh.positions, 3)
        }
      }

      if (simplified.length > merged.length * MIN_REDUCTION) {
        // Try again with other neighbours in the next round
        next.push(...children)
        continue
      }
      simplifiedAny = true

      let error = simplifyError
      let level = 0
      const centers = new Float32Array(children.length * 3)
      const radii = new Float32Array(children.length)
      children.forEach((child, i) => {
        error = Math.max(error, child.error)
        level = Math.max(level, child.level)
        centers[i * 3] = child.sphere.x
        centers[i * 3 + 1] = child.sphere.y
        centers[i * 3 + 2] = child.sphere.z
        radii[i] = child.sphere.r
      })
      const b = MeshoptClusterizer.computeSphereBounds(centers, 3, radii, 1)
      const sphere = {
        x: b.centerX,
        y: b.centerY,
        z: b.centerZ,
        r: b.radius,
      }
      for (const child of children) {
        child.parentSphere = sphere
        child.parentError = error
        done.push(child)
      }

      const global = new Uint32Array(simplified.length)
      for (let i = 0; i < simplified.length; i++)
        global[i] = mesh.vertices[simplified[i]!]!
      next.push(...clusterize(global, level + 1, sphere, error))

      if (options.yield && performance.now() - last > 30) {
        await options.yield()
        last = performance.now()
      }
    }

    pending = next
    // Nothing would simplify any further: what's left are the roots
    if (!simplifiedAny)
      break
  }

  done.push(...pending)
  return pack(done, vertexCount, indices.length)
}

/**
 * Groups of up to `size` clusters that share the most edges. A cluster without neighbours left (a loose part) joins
 * the nearest ones instead, so loose parts simplify together
 */
export function partition(clusters: { indices: Uint32Array, sphere: Sphere }[], size: number, remap: Uint32Array, vertexCount: number): number[][] {
  const n = clusters.length
  const adjacency: Map<number, number>[] = Array.from({ length: n }, () => new Map<number, number>())
  const edgeOwner = new Map<number, number>()
  clusters.forEach(({ indices }, c) => {
    for (let t = 0; t < indices.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = remap[indices[t + e]!]!
        const b = remap[indices[t + (e + 1) % 3]!]!
        const key = a < b
          ? a * vertexCount + b
          : b * vertexCount + a
        const other = edgeOwner.get(key)
        if (other === undefined) {
          edgeOwner.set(key, c)
        }
        else if (other !== c) {
          adjacency[c]!.set(other, (adjacency[c]!.get(other) ?? 0) + 1)
          adjacency[other]!.set(c, (adjacency[other]!.get(c) ?? 0) + 1)
        }
      }
    }
  })

  const order = mortonOrder(clusters.map(c => c.sphere))
  const position = new Int32Array(n)
  order.forEach((c, i) => (position[c] = i))
  const grouped = new Uint8Array(n)
  const groups: number[][] = []
  const distance = (a: Sphere, b: Sphere) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2

  for (const seed of order) {
    if (grouped[seed])
      continue
    const group = [seed]
    grouped[seed] = 1
    const shared = new Map<number, number>()
    const addNeighbours = (c: number) => {
      for (const [other, edges] of adjacency[c]!) {
        if (!grouped[other])
          shared.set(other, (shared.get(other) ?? 0) + edges)
      }
    }
    addNeighbours(seed)

    while (group.length < size) {
      let best = -1
      let bestEdges = 0
      for (const [other, edges] of shared) {
        if (grouped[other])
          continue
        if (edges > bestEdges) {
          best = other
          bestEdges = edges
        }
      }
      if (best < 0) {
        // No neighbour left: the nearest ungrouped cluster close by in space
        let bestDistance = Infinity
        for (let i = position[seed]! + 1; i < Math.min(n, position[seed]! + 32); i++) {
          const other = order[i]!
          if (grouped[other])
            continue
          const d = distance(clusters[seed]!.sphere, clusters[other]!.sphere)
          if (d < bestDistance) {
            best = other
            bestDistance = d
          }
        }
      }
      if (best < 0)
        break
      group.push(best)
      grouped[best] = 1
      shared.delete(best)
      addNeighbours(best)
    }
    groups.push(group)
  }
  return groups
}

/** The spheres' indices along a Z-order curve through their centers, so ones next to each other are close in space */
function mortonOrder(spheres: Sphere[]): number[] {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const s of spheres) {
    minX = Math.min(minX, s.x)
    minY = Math.min(minY, s.y)
    minZ = Math.min(minZ, s.z)
    maxX = Math.max(maxX, s.x)
    maxY = Math.max(maxY, s.y)
    maxZ = Math.max(maxZ, s.z)
  }
  const scale = 1023 / Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-9)
  const spread = (v: number) => {
    let x = Math.floor(v) & 1023
    x = (x | (x << 16)) & 0x030000FF
    x = (x | (x << 8)) & 0x0300F00F
    x = (x | (x << 4)) & 0x030C30C3
    x = (x | (x << 2)) & 0x09249249
    return x
  }
  const codes = spheres.map(s => spread((s.x - minX) * scale) | (spread((s.y - minY) * scale) << 1) | (spread((s.z - minZ) * scale) << 2))
  return spheres.map((_, i) => i).sort((a, b) => codes[a]! - codes[b]!)
}

function pack(clusters: Cluster[], vertexCount: number, sourceIndexCount: number): ClusterDag {
  const n = clusters.length
  let length = 0
  for (const c of clusters)
    length += c.indices.length

  const dag: ClusterDag = {
    vertexCount,
    sourceIndexCount,
    indices: new Uint32Array(length),
    clusterCount: n,
    indexStart: new Uint32Array(n),
    indexCount: new Uint32Array(n),
    bounds: new Float32Array(n * 4),
    error: new Float32Array(n),
    parentBounds: new Float32Array(n * 4),
    parentError: new Float32Array(n),
    level: new Uint8Array(n),
  }
  let at = 0
  clusters.forEach((c, i) => {
    dag.indices.set(c.indices, at)
    dag.indexStart[i] = at
    dag.indexCount[i] = c.indices.length
    at += c.indices.length
    const parent = c.parentSphere ?? c.sphere
    dag.bounds.set([
      c.sphere.x,
      c.sphere.y,
      c.sphere.z,
      c.sphere.r,
    ], i * 4)
    dag.parentBounds.set([parent.x, parent.y, parent.z, parent.r], i * 4)
    dag.error[i] = c.error
    dag.parentError[i] = c.parentError
    dag.level[i] = Math.min(c.level, 255)
  })
  return dag
}
