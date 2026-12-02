import { describe, expect, it } from 'vitest'
import { addShapePoint, insideShape, longestEdge, MAX_SHAPE_POINTS, removeShapePoint, shapeBounds, shapeFrom, squareShape } from '../../src/Prefab/Water/waterShape'

describe('a water\'s outline', () => {
  it('knows what is inside it, also where it bends in', () => {
    // An L: the square's top right corner cut out
    const shape = shapeFrom([
      [0, 0],
      [10, 0],
      [10, 5],
      [5, 5],
      [5, 10],
      [0, 10],
    ])!
    expect(insideShape(shape, 2, 2)).toBe(true)
    expect(insideShape(shape, 8, 2)).toBe(true)
    expect(insideShape(shape, 2, 8)).toBe(true)
    expect(insideShape(shape, 8, 8)).toBe(false)
    expect(insideShape(shape, -1, 5)).toBe(false)
    expect(shapeBounds(shape)).toEqual([0, 0, 10, 10])
  })

  it('takes points halfway along an edge, and gives them up down to three', () => {
    const shape = squareShape(10)
    expect(addShapePoint(shape, 0)).toBe(1)
    expect(shape[1]).toEqual([0, -5])
    expect(longestEdge([
      [0, 0],
      [1, 0],
      [1, 9],
      [0, 9],
    ])).toBe(1)
    expect(removeShapePoint(shape, 1)).toBe(true)
    expect(removeShapePoint(shape, 0)).toBe(true)
    expect(removeShapePoint(shape, 0)).toBe(false)
    expect(shape).toHaveLength(3)
  })

  it('reads only sensible outlines from a scene, and no more points than the shader holds', () => {
    expect(shapeFrom([
      [0, 0],
      [1, 1],
    ])).toBeUndefined()
    expect(shapeFrom([
      [0, 0],
      [1, 'x'],
      [2, 2],
    ])).toBeUndefined()
    expect(shapeFrom('square')).toBeUndefined()
    const many = Array.from({ length: 100 }, (_, i) => [
      Math.cos(i),
      Math.sin(i),
    ])
    expect(shapeFrom(many)).toHaveLength(MAX_SHAPE_POINTS)
    const full = shapeFrom(many)!
    expect(addShapePoint(full, 0)).toBe(-1)
  })
})
