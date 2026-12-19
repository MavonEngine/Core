/*
 * A water's outline: a polygon of points on the water's plane, x and z relative to its position, in order around it.
 * The surface is clipped to it; the editor moves, adds and removes its points.
 */

export type ShapePoint = [number, number]

/** Points an outline can have at most (the shader's uniform array) */
export const MAX_SHAPE_POINTS = 64
/** Points an outline has at least */
export const MIN_SHAPE_POINTS = 3

/** A square `size` m across, centred on the water's position */
export function squareShape(size = 40): ShapePoint[] {
  const h = size / 2
  return [
    [-h, -h],
    [h, -h],
    [h, h],
    [-h, h],
  ]
}

/** The outline from a scene file: at least 3 finite points, at most MAX_SHAPE_POINTS; otherwise undefined */
export function shapeFrom(value: unknown): ShapePoint[] | undefined {
  if (!Array.isArray(value) || value.length < MIN_SHAPE_POINTS)
    return undefined
  const points: unknown[] = value.slice(0, MAX_SHAPE_POINTS)
  const isPoint = (p: unknown): p is ShapePoint => Array.isArray(p) && p.length === 2 && (p as unknown[]).every(v => typeof v === 'number' && Number.isFinite(v))
  if (!points.every(isPoint))
    return undefined
  return points.map(p => [p[0], p[1]] as ShapePoint)
}

/** Whether (x, z) is inside the outline (even-odd: crossings of a ray along +x) */
export function insideShape(shape: ShapePoint[], x: number, z: number): boolean {
  let inside = false
  for (let i = 0, j = shape.length - 1; i < shape.length; j = i++) {
    const [ax, az] = shape[i]!
    const [bx, bz] = shape[j]!
    if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax)
      inside = !inside
  }
  return inside
}

/** The outline's bounds: [minX, minZ, maxX, maxZ] */
export function shapeBounds(shape: ShapePoint[]): [number, number, number, number] {
  let minX = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxZ = -Infinity
  for (const [x, z] of shape) {
    minX = Math.min(minX, x)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxZ = Math.max(maxZ, z)
  }
  return [minX, minZ, maxX, maxZ]
}

/** A point added halfway along the edge from point `index` to the next. Returns the new point's index, or -1 when full */
export function addShapePoint(shape: ShapePoint[], index: number): number {
  if (shape.length >= MAX_SHAPE_POINTS)
    return -1
  const a = shape[index]!
  const b = shape[(index + 1) % shape.length]!
  shape.splice(index + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
  return index + 1
}

/** The point that starts the longest edge */
export function longestEdge(shape: ShapePoint[]): number {
  let best = 0
  let longest = -1
  shape.forEach(([ax, az], i) => {
    const [bx, bz] = shape[(i + 1) % shape.length]!
    const length = Math.hypot(bx - ax, bz - az)
    if (length > longest) {
      longest = length
      best = i
    }
  })
  return best
}

/** Take point `index` away, unless that would leave fewer than MIN_SHAPE_POINTS. Whether it did */
export function removeShapePoint(shape: ShapePoint[], index: number): boolean {
  if (shape.length <= MIN_SHAPE_POINTS || index < 0 || index >= shape.length)
    return false
  shape.splice(index, 1)
  return true
}
