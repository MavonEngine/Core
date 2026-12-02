import type { ClusterDag } from './clusterDag'
import { BufferAttribute, BufferGeometry } from 'three'

/**
 * The triangles of `dag` at one error everywhere: the clusters fine enough for it whose coarser replacement isn't.
 * A cut like `selectClusters` makes, with every cluster as far away, so it meets without cracks too
 */
export function cutIndices(dag: ClusterDag, error: number): Uint32Array {
  let length = 0
  for (let i = 0; i < dag.clusterCount; i++) {
    if (dag.error[i]! <= error && dag.parentError[i]! > error)
      length += dag.indexCount[i]!
  }
  const out = new Uint32Array(length)
  let at = 0
  for (let i = 0; i < dag.clusterCount; i++) {
    if (dag.error[i]! <= error && dag.parentError[i]! > error) {
      const start = dag.indexStart[i]!
      out.set(dag.indices.subarray(start, start + dag.indexCount[i]!), at)
      at += dag.indexCount[i]!
    }
  }
  return out
}

/**
 * The errors `dag` can be cut at, from 0 up, each with how many triangles the cut has: one sweep over the clusters,
 * each counting from its own error up to (not including) its replacement's
 */
export function triangleCurve(dag: ClusterDag): { errors: number[], triangles: number[] } {
  // Replacements' errors too: one simplified to nothing has no clusters of its own
  const errors = [
    ...new Set([
      0,
      ...dag.error,
      ...dag.parentError.filter(e => e !== Infinity),
    ]),
  ].sort((a, b) => a - b)
  const at = new Map(errors.map((e, i) => [e, i]))
  const delta = new Float64Array(errors.length + 1)
  for (let i = 0; i < dag.clusterCount; i++) {
    const triangles = dag.indexCount[i]! / 3
    delta[at.get(dag.error[i]!)!]! += triangles
    const parent = dag.parentError[i]!
    if (parent !== Infinity)
      delta[at.get(parent)!]! -= triangles
  }
  const triangles: number[] = []
  let sum = 0
  for (let i = 0; i < errors.length; i++) {
    sum += delta[i]!
    triangles.push(Math.round(sum))
  }
  return { errors, triangles }
}

/** The smallest error `dag` can be cut at with at most `maxTriangles` (its coarsest when none is that small) */
export function errorForTriangles(dag: ClusterDag, maxTriangles: number): number {
  const { errors, triangles } = triangleCurve(dag)
  const i = triangles.findIndex(t => t <= maxTriangles)
  return i < 0
    ? errors.at(-1)!
    : errors[i]!
}

/**
 * The errors to cut `dag` at for a few levels of detail: `floor` (0, the full mesh, by default), then each about half
 * the triangles of the one before, down to the coarsest the hierarchy has
 */
export function cutErrors(dag: ClusterDag, maxLevels = 8, floor = 0): number[] {
  const { errors, triangles } = triangleCurve(dag)
  let i = errors.findIndex(e => e >= floor)
  if (i < 0)
    i = errors.length - 1
  const levels = [errors[i]!]
  let last = triangles[i]!
  for (i++; i < errors.length && levels.length < maxLevels; i++) {
    if (triangles[i]! <= last * 0.55) {
      levels.push(errors[i]!)
      last = triangles[i]!
    }
  }
  // Down to the roots: the coarsest there is
  const coarsest = errors.length - 1
  if (levels.at(-1) !== errors[coarsest] && triangles[coarsest]! < last) {
    if (levels.length >= maxLevels)
      levels[levels.length - 1] = errors[coarsest]!
    else
      levels.push(errors[coarsest]!)
  }
  return levels
}

/**
 * A few fixed levels of detail of one geometry, cut from its `ClusterDag`: for instanced meshes, whose instances all
 * draw the same index, e.g. vegetation. Each level shares the geometry's vertex attributes and has its own index.
 */
export class LodCuts {
  readonly levels: { error: number, triangles: number, geometry: BufferGeometry }[]

  /** `maxTriangles`: the most the finest level has, 0 for the full mesh */
  constructor(source: BufferGeometry, dag: ClusterDag, maxTriangles = 0) {
    if (!source.boundingSphere)
      source.computeBoundingSphere()
    if (!source.boundingBox)
      source.computeBoundingBox()
    const floor = maxTriangles > 0
      ? errorForTriangles(dag, maxTriangles)
      : 0
    this.levels = cutErrors(dag, 8, floor).map((error) => {
      // The full mesh is the geometry itself
      if (error === 0)
        return { error, triangles: dag.sourceIndexCount / 3, geometry: source }
      const indices = cutIndices(dag, error)
      const geometry = new BufferGeometry()
      for (const [name, attribute] of Object.entries(source.attributes))
        geometry.setAttribute(name, attribute)
      geometry.setIndex(new BufferAttribute(dag.vertexCount <= 65536
        ? Uint16Array.from(indices)
        : indices, 1))
      geometry.boundingSphere = source.boundingSphere!.clone()
      geometry.boundingBox = source.boundingBox!.clone()
      return { error, triangles: indices.length / 3, geometry }
    })
  }

  /** The coarsest level whose error is at most `maxError`, in the geometry's units */
  level(maxError: number): number {
    let level = 0
    while (level + 1 < this.levels.length && this.levels[level + 1]!.error <= maxError)
      level++
    return level
  }

  /** The geometry of the coarsest level whose error is at most `maxError` */
  pick(maxError: number): BufferGeometry {
    return this.levels[this.level(maxError)]!.geometry
  }

  dispose() {
    for (const { geometry } of this.levels.slice(1)) {
      // Disposing frees every attribute's GPU buffer: the vertex ones are the source's, still in use
      for (const name of Object.keys(geometry.attributes))
        geometry.deleteAttribute(name)
      geometry.dispose()
    }
  }
}
