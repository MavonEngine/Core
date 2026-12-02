import type { Heightmap } from './terrainData'

/*
 * The triangles of a terrain's mesh, fewer where the ground is flat. A right-triangulated irregular network (RTIN,
 * the approach of Mapbox's Martini): the square of samples starts as two triangles, and a triangle splits in two
 * across its longest side only while the ground between its corners strays more than `maxError` meters from it.
 * A flat terrain is two triangles; sculpting splits only the triangles over what changed. Splits that one triangle
 * needs are forced on its neighbour too, so the mesh has no cracks.
 *
 * Needs 2^k + 1 samples per side. The triangles index the full grid of samples, so the vertices stay one per sample
 * and only the index buffer changes.
 */

/** The triangles of every level, as the grid coordinates of the two corners on their longest side. Shared per size */
const hierarchies = new Map<number, { coords: Uint16Array, count: number, parents: number }>()

function hierarchy(size: number) {
  let cached = hierarchies.get(size)
  if (cached)
    return cached
  const tile = size - 1
  const count = tile * tile * 2 - 2
  const parents = count - tile * tile
  const coords = new Uint16Array(count * 4)
  for (let i = 0; i < count; i++) {
    let id = i + 2
    let ax = 0
    let ay = 0
    let bx = 0
    let by = 0
    let cx = 0
    let cy = 0
    if (id & 1) {
      bx = by = cx = tile
    }
    else {
      ax = ay = cy = tile
    }
    for (id >>= 1; id > 1; id >>= 1) {
      const mx = (ax + bx) >> 1
      const my = (ay + by) >> 1
      if (id & 1) {
        bx = ax
        by = ay
        ax = cx
        ay = cy
      }
      else {
        ax = bx
        ay = by
        bx = cx
        by = cy
      }
      cx = mx
      cy = my
    }
    const k = i * 4
    coords[k] = ax
    coords[k + 1] = ay
    coords[k + 2] = bx
    coords[k + 3] = by
  }
  cached = { coords, count, parents }
  hierarchies.set(size, cached)
  return cached
}

/** Whether a grid of `resolution` samples per side can be meshed adaptively */
export function canSimplify(resolution: number): boolean {
  const tile = resolution - 1
  return tile >= 2 && (tile & (tile - 1)) === 0
}

export class TerrainMesh {
  /**
   * Per sample, the most the ground strays from the triangles that sample would split, theirs and their children's.
   * A sample is in the mesh when its error is over `maxError`
   */
  readonly errors: Float32Array

  constructor(readonly size: number, private readonly heights: Float32Array) {
    if (!canSimplify(size))
      throw new Error(`An adaptive terrain mesh needs 2^k + 1 samples per side, got ${size}`)
    this.errors = new Float32Array(size * size)
    this.update()
  }

  /** Work the errors out again after the heights changed */
  update(): void {
    const { coords, count, parents } = hierarchy(this.size)
    this.errors.fill(0)
    for (let i = count - 1; i >= 0; i--)
      this.triangle(coords, i, parents)
  }

  private triangle(coords: Uint16Array, i: number, parents: number): void {
    const { errors, heights, size } = this
    const k = i * 4
    const ax = coords[k]
    const ay = coords[k + 1]
    const bx = coords[k + 2]
    const by = coords[k + 3]
    const mx = (ax + bx) >> 1
    const my = (ay + by) >> 1
    const cx = mx + my - ay
    const cy = my + ax - mx
    const middle = my * size + mx
    const error = Math.abs((heights[ay * size + ax] + heights[by * size + bx]) / 2 - heights[middle])
    let e = Math.max(errors[middle], error)
    if (i < parents) {
      e = Math.max(
        e,
        errors[((ay + cy) >> 1) * size + ((ax + cx) >> 1)],
        errors[((by + cy) >> 1) * size + ((bx + cx) >> 1)],
      )
    }
    errors[middle] = e
  }

  /** The triangles for a tolerance in meters, counter-clockwise seen from above, as indices into the grid */
  indices(maxError: number): Uint32Array {
    const { errors, size } = this
    const tile = size - 1
    let n = 0
    let out = new Uint32Array(1024)
    const emit = (a: number, b: number, c: number) => {
      if (n + 3 > out.length) {
        const grown = new Uint32Array(out.length * 2)
        grown.set(out)
        out = grown
      }
      out[n++] = a
      out[n++] = b
      out[n++] = c
    }
    const split = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => {
      const mx = (ax + bx) >> 1
      const my = (ay + by) >> 1
      if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && errors[my * size + mx] > maxError) {
        split(cx, cy, ax, ay, mx, my)
        split(bx, by, cx, cy, mx, my)
        return
      }
      const a = ay * size + ax
      const b = by * size + bx
      const c = cy * size + cx
      // Counter-clockwise from +y, with x along columns and z along rows, is clockwise in (col, row)
      if ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax) < 0)
        emit(a, b, c)
      else
        emit(a, c, b)
    }
    split(0, 0, tile, tile, tile, 0)
    split(tile, tile, 0, 0, 0, tile)
    return out.slice(0, n)
  }
}

/**
 * The triangles TerrainMesh picks for a heightmap, as indices into its grid of samples. Undefined when it can't be
 * simplified, for every cell to be used
 */
export function terrainTriangles(heightmap: Heightmap, maxError: number): Uint32Array | undefined {
  return canSimplify(heightmap.resolution)
    ? new TerrainMesh(heightmap.resolution, heightmap.heights).indices(maxError)
    : undefined
}
