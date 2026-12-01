import type { ClusterDag } from '../../src/AutoLod/clusterDag'
import type { LodView } from '../../src/AutoLod/selectClusters'
import { describe, expect, it } from 'vitest'
import { buildClusterDag } from '../../src/AutoLod/buildClusterDag'
import { decodeAutoLod, encodeAutoLod } from '../../src/AutoLod/clusterDag'
import { selectClusters } from '../../src/AutoLod/selectClusters'

/** A flat n x n vertex grid on y = 0 from 0 to `size`. With `seam`, the middle column of vertices is doubled, like a UV seam */
function grid(n: number, size = 1, seam = false, wave = 0) {
  const columns = seam
    ? n + 1
    : n
  const mid = Math.floor(n / 2)
  const positions = new Float32Array(n * columns * 3)
  const column = (c: number, left: boolean) => seam && (c > mid || (c === mid && !left))
    ? c + 1
    : c
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < columns; c++) {
      const x = seam && c > mid
        ? c - 1
        : c
      positions.set([x / (n - 1) * size, wave * Math.sin(x * 0.7) * Math.cos(r * 0.5), r / (n - 1) * size], (r * columns + c) * 3)
    }
  }
  const indices: number[] = []
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const left = c < mid
      const a = r * columns + column(c, left)
      const b = r * columns + column(c + 1, left)
      const d = (r + 1) * columns + column(c, left)
      const e = (r + 1) * columns + column(c + 1, left)
      indices.push(a, d, b, b, d, e)
    }
  }
  return {
    positions,
    indices: new Uint32Array(indices),
  }
}

function area(dag: ClusterDag, positions: Float32Array, selected: Uint32Array, count: number): number {
  let total = 0
  for (let s = 0; s < count; s++) {
    const i = selected[s]!
    for (let k = dag.indexStart[i]!; k < dag.indexStart[i]! + dag.indexCount[i]!; k += 3) {
      const [a, b, c] = [dag.indices[k]!, dag.indices[k + 1]!, dag.indices[k + 2]!].map(v => positions.subarray(v * 3, v * 3 + 3))
      const u = [b![0]! - a![0]!, b![1]! - a![1]!, b![2]! - a![2]!]
      const v = [c![0]! - a![0]!, c![1]! - a![1]!, c![2]! - a![2]!]
      total += Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!) / 2
    }
  }
  return total
}

function triangles(dag: ClusterDag, selected: Uint32Array, count: number): number {
  let total = 0
  for (let s = 0; s < count; s++)
    total += dag.indexCount[selected[s]!]! / 3
  return total
}

function view(x: number, y: number, z: number, threshold = 1): LodView {
  return {
    x,
    y,
    z,
    pixelsPerUnit: 1000,
    orthographic: false,
    threshold,
  }
}

describe('buildClusterDag', async () => {
  const mesh = grid(129, 10)
  const dag = await buildClusterDag(mesh)

  it('keeps the finest level as the whole mesh', () => {
    let finest = 0
    for (let i = 0; i < dag.clusterCount; i++) {
      if (dag.level[i] === 0)
        finest += dag.indexCount[i]!
    }
    expect(finest).toBe(mesh.indices.length)
    expect(dag.vertexCount).toBe(129 * 129)
    expect(dag.sourceIndexCount).toBe(mesh.indices.length)
  })

  it('simplifies down to a few roots', () => {
    let roots = 0
    let rootTriangles = 0
    for (let i = 0; i < dag.clusterCount; i++) {
      if (dag.parentError[i] === Infinity) {
        roots++
        rootTriangles += dag.indexCount[i]! / 3
      }
    }
    expect(roots).toBeLessThanOrEqual(4)
    expect(rootTriangles).toBeLessThan(mesh.indices.length / 3 / 50)
    expect(Math.max(...dag.level)).toBeGreaterThanOrEqual(5)
  })

  it('never gets finer going up, and a parent\'s sphere holds its child\'s', () => {
    for (let i = 0; i < dag.clusterCount; i++) {
      expect(dag.parentError[i]).toBeGreaterThanOrEqual(dag.error[i]!)
      const o = i * 4
      const d = Math.hypot(dag.parentBounds[o]! - dag.bounds[o]!, dag.parentBounds[o + 1]! - dag.bounds[o + 1]!, dag.parentBounds[o + 2]! - dag.bounds[o + 2]!)
      expect(d + dag.bounds[o + 3]!).toBeLessThanOrEqual(dag.parentBounds[o + 3]! * 1.001 + 1e-5)
    }
  })

  it('covers the surface exactly once from anywhere: no gaps, no overlaps', () => {
    const out = new Uint32Array(dag.clusterCount)
    for (const [x, y, z] of [
      [5, 0.5, 5],
      [0, 2, 0],
      [20, 5, -3],
      [5, 40, 5],
      [-100, 10, 50],
      [5, 0.01, 9.9],
    ]) {
      const count = selectClusters(dag, view(x!, y!, z!), out)
      expect(area(dag, mesh.positions, out, count)).toBeCloseTo(100, 1)
    }
  })

  it('draws fewer triangles further away', async () => {
    const bumpy = grid(129, 10, false, 0.05)
    const bumpyDag = await buildClusterDag(bumpy)
    const out = new Uint32Array(bumpyDag.clusterCount)
    const near = triangles(bumpyDag, out, selectClusters(bumpyDag, view(5, 0.5, 5, 0.01), out))
    const middle = triangles(bumpyDag, out, selectClusters(bumpyDag, view(5, 10, 5), out))
    const far = triangles(bumpyDag, out, selectClusters(bumpyDag, view(5, 500, 5), out))
    expect(near).toBe(bumpy.indices.length / 3)
    expect(middle).toBeLessThan(near)
    expect(far).toBeLessThan(near / 20)
  })

  it('simplifies across UV seams', async () => {
    const seamed = grid(65, 1, true)
    const seamDag = await buildClusterDag(seamed)
    const out = new Uint32Array(seamDag.clusterCount)
    const count = selectClusters(seamDag, {
      ...view(0.5, 1000, 0.5),
      threshold: 1e9,
    }, out)
    expect(triangles(seamDag, out, count)).toBeLessThan(seamed.indices.length / 3 / 20)
    expect(area(seamDag, seamed.positions, out, count)).toBeCloseTo(1, 2)
  })

  it('simplifies loose parts together', async () => {
    // 64 separate small grids side by side
    const parts = 64
    const part = grid(9, 1)
    const positions = new Float32Array(part.positions.length * parts)
    const indices = new Uint32Array(part.indices.length * parts)
    for (let p = 0; p < parts; p++) {
      for (let v = 0; v < part.positions.length; v += 3)
        positions.set([part.positions[v]! + (p % 8) * 1.5, 0, part.positions[v + 2]! + Math.floor(p / 8) * 1.5], p * part.positions.length + v)
      indices.set(part.indices.map(i => i + p * part.positions.length / 3), p * part.indices.length)
    }
    const looseDag = await buildClusterDag({ positions, indices })
    let roots = 0
    for (let i = 0; i < looseDag.clusterCount; i++) {
      roots += looseDag.parentError[i] === Infinity
        ? 1
        : 0
    }
    expect(roots).toBeLessThan(16)
  })
})

describe('selectClusters', async () => {
  const dag = await buildClusterDag(grid(65, 10))

  it('draws nothing outside the frustum', async () => {
    const { Frustum, Matrix4, PerspectiveCamera } = await import('three')
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
    camera.position.set(5, 1, 5)
    camera.lookAt(5, 1, 100)
    camera.updateMatrixWorld()
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
    const out = new Uint32Array(dag.clusterCount)
    const all = selectClusters(dag, view(5, 1, 5), out)
    const culled = selectClusters(dag, {
      ...view(5, 1, 5),
      frustum,
    }, out)
    expect(culled).toBeGreaterThan(0)
    expect(culled).toBeLessThan(all)
  })
})

describe('the Auto LOD file', async () => {
  it('reads back what it wrote', async () => {
    const dag = await buildClusterDag(grid(33))
    const read = decodeAutoLod(encodeAutoLod({
      meshes: [dag, null],
    }))
    expect(read.meshes[1]).toBeNull()
    const back = read.meshes[0]!
    expect(back.clusterCount).toBe(dag.clusterCount)
    expect([...back.indices]).toEqual([...dag.indices])
    expect([...back.parentError]).toEqual([...dag.parentError])
    expect([...back.level]).toEqual([...dag.level])
    expect([...back.bounds]).toEqual([...dag.bounds])
  })

  it('rejects other files', () => {
    expect(() => decodeAutoLod(new Uint32Array([1, 2, 3]).buffer)).toThrow('Not an Auto LOD file')
    const cut = encodeAutoLod({
      meshes: [
        {
          vertexCount: 3,
          sourceIndexCount: 3,
          indices: new Uint32Array(3),
          clusterCount: 0,
          indexStart: new Uint32Array(0),
          indexCount: new Uint32Array(0),
          bounds: new Float32Array(0),
          error: new Float32Array(0),
          parentBounds: new Float32Array(0),
          parentError: new Float32Array(0),
          level: new Uint8Array(0),
        },
      ],
    })
    expect(() => decodeAutoLod(cut.slice(0, cut.byteLength - 4))).toThrow('cut short')
  })
})

describe('lodCuts', async () => {
  const { cutErrors, cutIndices, LodCuts } = await import('../../src/AutoLod/lodCuts')
  const { BufferAttribute, BufferGeometry } = await import('three')
  const bumpy = grid(129, 10, false, 0.05)
  const dag = await buildClusterDag(bumpy)

  it('cuts levels of about half the triangles each, from the full mesh down', () => {
    const errors = cutErrors(dag)
    expect(errors[0]).toBe(0)
    expect(errors.length).toBeGreaterThanOrEqual(4)
    const triangles = errors.map(e => cutIndices(dag, e).length / 3)
    expect(triangles[0]).toBe(bumpy.indices.length / 3)
    for (let i = 1; i < triangles.length; i++)
      expect(triangles[i]).toBeLessThan(triangles[i - 1]! * 0.6)
  })

  it('covers the whole surface at every level', () => {
    const flat = grid(129, 10)
    return buildClusterDag(flat).then((flatDag) => {
      for (const error of cutErrors(flatDag)) {
        const indices = cutIndices(flatDag, error)
        let total = 0
        for (let k = 0; k < indices.length; k += 3) {
          const [a, b, c] = [indices[k]!, indices[k + 1]!, indices[k + 2]!].map(v => flat.positions.subarray(v * 3, v * 3 + 3))
          total += Math.abs((b![0]! - a![0]!) * (c![2]! - a![2]!) - (c![0]! - a![0]!) * (b![2]! - a![2]!)) / 2
        }
        // A missing cluster would be ~0.3 at the fine levels. The coarse ones may round the border off by their error
        expect(Math.abs(total - 100)).toBeLessThanOrEqual(40 * error + 0.05)
      }
    })
  })

  it('picks the coarsest level an error allows, sharing the vertices', () => {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(bumpy.positions, 3))
    geometry.setIndex(new BufferAttribute(bumpy.indices, 1))
    const cuts = new LodCuts(geometry, dag)
    expect(cuts.pick(0)).toBe(geometry)
    expect(cuts.level(Infinity)).toBe(cuts.levels.length - 1)
    const coarse = cuts.pick(Infinity)
    expect(coarse.getAttribute('position')).toBe(geometry.getAttribute('position'))
    expect(coarse.index!.count).toBeLessThan(bumpy.indices.length / 20)
    cuts.dispose()
    expect(geometry.getAttribute('position')).toBeDefined()
  })
})

describe('the triangle cap', async () => {
  const { cutIndices, errorForTriangles, LodCuts, triangleCurve } = await import('../../src/AutoLod/lodCuts')
  const { BufferAttribute, BufferGeometry } = await import('three')
  const { modelLodSettingsFrom } = await import('../../src/AutoLod/modelLodSettingsData')
  const flat = grid(129, 10)
  const flatDag = await buildClusterDag(flat)
  const bumpy = grid(129, 10, false, 0.05)
  const dag = await buildClusterDag(bumpy)

  it('counts each cut\'s triangles in one sweep', () => {
    const { errors, triangles } = triangleCurve(dag)
    expect(triangles[0]).toBe(bumpy.indices.length / 3)
    errors.forEach((error, i) => expect(triangles[i]).toBe(cutIndices(dag, error).length / 3))
  })

  it('finds the finest cut under a cap', () => {
    const cap = 5000
    const error = errorForTriangles(dag, cap)
    expect(cutIndices(dag, error).length / 3).toBeLessThanOrEqual(cap)
    // Anything finer would be over it
    const { errors, triangles } = triangleCurve(dag)
    const i = errors.indexOf(error)
    expect(i).toBeGreaterThan(0)
    expect(triangles[i - 1]).toBeGreaterThan(cap)
  })

  it('draws no more than the cap however close, still covering the surface', () => {
    const out = new Uint32Array(flatDag.clusterCount)
    const minError = errorForTriangles(flatDag, 4000)
    for (const [x, y, z] of [
      [5, 0.01, 5],
      [0, 2, 0],
      [20, 5, -3],
    ]) {
      const count = selectClusters(flatDag, {
        ...view(x!, y!, z!, 0.001),
        minError,
      }, out)
      expect(triangles(flatDag, out, count)).toBeLessThanOrEqual(4000)
      expect(Math.abs(area(flatDag, flat.positions, out, count) - 100)).toBeLessThanOrEqual(40 * minError + 0.05)
    }
  })

  it('starts the levels at the cap', () => {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(bumpy.positions, 3))
    geometry.setIndex(new BufferAttribute(bumpy.indices, 1))
    const cuts = new LodCuts(geometry, dag, 5000)
    expect(cuts.levels[0]!.triangles).toBeLessThanOrEqual(5000)
    expect(cuts.pick(0)).not.toBe(geometry)
    expect(new LodCuts(geometry, dag).pick(0)).toBe(geometry)
  })

  it('reads model settings, defaults where they make no sense', () => {
    expect(modelLodSettingsFrom({ maxTriangles: 100_000.4 })).toEqual({ maxTriangles: 100_000 })
    expect(modelLodSettingsFrom({ maxTriangles: -5 })).toEqual({ maxTriangles: 0 })
    expect(modelLodSettingsFrom('nonsense')).toEqual({ maxTriangles: 0 })
  })
})
