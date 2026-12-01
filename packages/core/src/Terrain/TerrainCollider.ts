import type { Collider, World } from '@dimforge/rapier3d-compat'
import type { Quaternion, Vector3 } from 'three'
import type { Heightmap } from './terrainData'
import RAPIER from '@dimforge/rapier3d-compat'

export interface TerrainPlacement {
  position: Vector3
  quaternion: Quaternion
  scale: Vector3
}

/**
 * A fixed collider shaped like a terrain. The client and the server build it from the same heights.
 *
 * Given `triangles` (indices into the grid of samples, the ones TerrainMesh picks for the mesh) it is a triangle mesh
 * of just those, so flat ground costs a couple of triangles like it does to draw. Without, a heightfield of every sample
 */
export class TerrainCollider {
  collider: Collider

  constructor(private readonly world: World, heightmap: Heightmap, placement: TerrainPlacement, triangles?: Uint32Array) {
    this.collider = world.createCollider(TerrainCollider.desc(heightmap, placement.scale, triangles))
    this.place(placement)
  }

  static desc(heightmap: Heightmap, scale: Vector3, triangles?: Uint32Array): RAPIER.ColliderDesc {
    if (triangles)
      return TerrainCollider.trimesh(heightmap, scale, triangles)
    const cells = heightmap.resolution - 1
    return RAPIER.ColliderDesc.heightfield(cells, cells, heightmap.toColumnMajor(), {
      x: heightmap.size * scale.x,
      y: scale.y,
      z: heightmap.size * scale.z,
    })
  }

  /** Only the samples the triangles use become vertices */
  private static trimesh(heightmap: Heightmap, scale: Vector3, triangles: Uint32Array): RAPIER.ColliderDesc {
    const n = heightmap.resolution
    const remap = new Map<number, number>()
    const indices = new Uint32Array(triangles.length)
    const vertices: number[] = []
    for (let i = 0; i < triangles.length; i++) {
      const sample = triangles[i]
      let vertex = remap.get(sample)
      if (vertex === undefined) {
        vertex = remap.size
        remap.set(sample, vertex)
        const col = sample % n
        const row = (sample - col) / n
        vertices.push(heightmap.x(col) * scale.x, heightmap.heights[sample] * scale.y, heightmap.z(row) * scale.z)
      }
      indices[i] = vertex
    }
    // Without the fix, things sliding over the ground bump on the edges between its triangles
    return RAPIER.ColliderDesc.trimesh(new Float32Array(vertices), indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES)
  }

  place(placement: Pick<TerrainPlacement, 'position' | 'quaternion'>): void {
    const { position: p, quaternion: q } = placement
    this.collider.setTranslation({ x: p.x, y: p.y, z: p.z })
    this.collider.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
  }

  /** Replaces the shape, after the heights, the triangles or the scale changed */
  reshape(heightmap: Heightmap, placement: TerrainPlacement, triangles?: Uint32Array): void {
    this.world.removeCollider(this.collider, false)
    this.collider = this.world.createCollider(TerrainCollider.desc(heightmap, placement.scale, triangles))
    this.place(placement)
  }

  destroy(): void {
    this.world.removeCollider(this.collider, false)
  }
}
