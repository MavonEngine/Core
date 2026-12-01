import { describe, expect, it } from 'vitest'
import { canSimplify, TerrainMesh } from '../../src/Terrain/terrainMesh'

const n = 65

function bump(heights: Float32Array, col: number, row: number, radius: number, height: number) {
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const d = Math.hypot(c - col, r - row) / radius
      if (d < 1)
        heights[r * n + c] += (1 - d * d) * height
    }
  }
}

function triangles(indices: Uint32Array) {
  const out: [number, number][][] = []
  for (let i = 0; i < indices.length; i += 3) {
    out.push([indices[i], indices[i + 1], indices[i + 2]].map(v => [
      v % n,
      Math.floor(v / n),
    ] as [number, number]))
  }
  return out
}

/** Vertices lying inside another triangle's side: a crack in the mesh */
function tJunctions(indices: Uint32Array): number {
  const used = new Set(indices)
  let found = 0
  for (const tri of triangles(indices)) {
    for (let i = 0; i < 3; i++) {
      const [ax, ay] = tri[i]
      const [bx, by] = tri[(i + 1) % 3]
      const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay))
      for (let s = 1; s < steps; s++) {
        const x = ax + (bx - ax) * s / steps
        const y = ay + (by - ay) * s / steps
        if (Number.isInteger(x) && Number.isInteger(y) && used.has(y * n + x))
          found++
      }
    }
  }
  return found
}

describe('terrainMesh', () => {
  it('needs 2^k + 1 samples per side', () => {
    expect(canSimplify(65)).toBe(true)
    expect(canSimplify(1025)).toBe(true)
    expect(canSimplify(64)).toBe(false)
    expect(canSimplify(100)).toBe(false)
    expect(() => new TerrainMesh(100, new Float32Array(100 * 100))).toThrow()
  })

  it('draws flat ground, even raised or tilted, as two triangles', () => {
    const heights = new Float32Array(n * n)
    expect(new TerrainMesh(n, heights).indices(0.01)).toHaveLength(6)
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++)
        heights[r * n + c] = 3 + c * 0.5 - r * 0.25
    }
    expect(new TerrainMesh(n, heights).indices(0.01)).toHaveLength(6)
  })

  it('adds triangles only around what was sculpted', () => {
    const heights = new Float32Array(n * n)
    const mesh = new TerrainMesh(n, heights)
    bump(heights, 12, 12, 6, 4)
    mesh.update()
    const indices = mesh.indices(0.01)
    const count = indices.length / 3
    expect(count).toBeGreaterThan(2)
    expect(count).toBeLessThan((n - 1) * (n - 1) * 2 / 4)
    // The far corner stays coarse: no small triangles there
    for (const tri of triangles(indices)) {
      if (tri.every(([c, r]) => c > 40 && r > 40)) {
        const span = Math.max(...tri.map(([c]) => c)) - Math.min(...tri.map(([c]) => c))
        expect(span).toBeGreaterThanOrEqual(8)
      }
    }
  })

  it('goes back to two triangles once the ground is flat again', () => {
    const heights = new Float32Array(n * n)
    const mesh = new TerrainMesh(n, heights)
    bump(heights, 30, 30, 10, 2)
    mesh.update()
    heights.fill(0)
    mesh.update()
    expect(mesh.indices(0.01)).toHaveLength(6)
  })

  it('has no cracks between coarse and fine triangles', () => {
    const heights = new Float32Array(n * n)
    bump(heights, 20, 40, 7, 3)
    bump(heights, 50, 10, 3, 1)
    const indices = new TerrainMesh(n, heights).indices(0.01)
    expect(tJunctions(indices)).toBe(0)
  })

  it('winds every triangle to face up', () => {
    const heights = new Float32Array(n * n)
    bump(heights, 32, 32, 12, 5)
    for (const [[ax, az], [bx, bz], [cx, cz]] of triangles(new TerrainMesh(n, heights).indices(0.01))) {
      // y of (b - a) × (c - a), with x along columns and z along rows
      expect((bz - az) * (cx - ax) - (bx - ax) * (cz - az)).toBeGreaterThan(0)
    }
  })

  it('keeps every bend with no tolerance', () => {
    const heights = new Float32Array(n * n)
    for (let i = 0; i < heights.length; i++)
      heights[i] = Math.sin(i * 1.3)
    expect(new TerrainMesh(n, heights).indices(0)).toHaveLength((n - 1) * (n - 1) * 6)
  })
})
