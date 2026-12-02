import type { Frustum } from 'three'
import type { ClusterDag } from './clusterDag'

/** Where a `ClusterDag` is seen from, all in the mesh's own space */
export interface LodView {
  /** The camera's position */
  x: number
  y: number
  z: number
  /**
   * Screen pixels one unit of error covers: at distance 1 for a perspective camera (the viewport's height in pixels
   * over 2 tan(fov / 2)), anywhere for an orthographic one
   */
  pixelsPerUnit: number
  orthographic: boolean
  /** The most pixels a cluster's error may cover on screen */
  threshold: number
  /** Leaves out clusters wholly outside it, when given */
  frustum?: Frustum
  /**
   * Clusters with at most this error count as fine enough from anywhere, so nothing finer is drawn: caps the detail,
   * e.g. at a number of triangles (see `errorForTriangles()`). 0 by default
   */
  minError?: number
}

/** How many pixels `error`, measured from the sphere at `bounds[i * 4]`, covers on screen */
function projectedError(bounds: Float32Array, i: number, error: number, view: LodView): number {
  if (error === 0)
    return 0
  if (error === Infinity)
    return Infinity
  if (view.orthographic)
    return error * view.pixelsPerUnit
  const o = i * 4
  const dx = bounds[o]! - view.x
  const dy = bounds[o + 1]! - view.y
  const dz = bounds[o + 2]! - view.z
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz) - bounds[o + 3]!
  // Inside the sphere: as close as it gets, so as fine as it gets
  if (d <= 1e-6)
    return Infinity
  return error * view.pixelsPerUnit / d
}

function outside(frustum: Frustum, bounds: Float32Array, i: number): boolean {
  const o = i * 4
  const x = bounds[o]!
  const y = bounds[o + 1]!
  const z = bounds[o + 2]!
  const r = bounds[o + 3]!
  for (const { normal, constant } of frustum.planes) {
    if (normal.x * x + normal.y * y + normal.z * z + constant < -r)
      return true
  }
  return false
}

/**
 * The clusters to draw from `view`: the ones fine enough (their error covers at most `threshold` pixels) whose
 * coarser replacement isn't. Both tests use the group's sphere, which every cluster of a group shares, so a group
 * is either drawn in full at one level or not at all, and neighbouring levels meet without gaps or overlaps.
 *
 * Writes the cluster indices into `out` (at least `dag.clusterCount` long) and returns how many.
 */
export function selectClusters(dag: ClusterDag, view: LodView, out: Uint32Array): number {
  let count = 0
  const floor = view.minError ?? 0
  for (let i = 0; i < dag.clusterCount; i++) {
    // Its replacement is fine enough: under the cap, or from here
    if (dag.parentError[i]! <= floor || projectedError(dag.parentBounds, i, dag.parentError[i]!, view) <= view.threshold)
      continue
    if (dag.error[i]! > floor && projectedError(dag.bounds, i, dag.error[i]!, view) > view.threshold)
      continue
    if (view.frustum && outside(view.frustum, dag.bounds, i))
      continue
    out[count++] = i
  }
  return count
}
