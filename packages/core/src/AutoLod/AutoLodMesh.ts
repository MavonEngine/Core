import type { Camera, Material, Mesh } from 'three'
import type { ClusterDag } from './clusterDag'
import type { LodView } from './selectClusters'
import { BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Frustum, Matrix4, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
import { selectClusters } from './selectClusters'

const active = new Set<AutoLodMesh>()
const clustersMaterial = new MeshBasicMaterial({ vertexColors: true })
const matrix = new Matrix4()
const cameraPosition = new Vector3()
const color = new Color()

/** Shows every Auto LOD mesh's drawn clusters in a colour each, instead of its material */
export const autoLodDebug = {
  showClusters: false,
}

/**
 * A `Mesh` drawn with Auto LOD: each frame, only the clusters of its `ClusterDag` that are fine enough from the camera.
 * The mesh gets a geometry of its own that shares the vertex attributes and has an index of the chosen clusters'
 * triangles; `dispose()` puts its geometry back.
 */
export class AutoLodMesh {
  readonly mesh: Mesh
  readonly dag: ClusterDag
  /** The most pixels a cluster's simplification may move its surface on screen */
  errorPixels = 1
  /** Triangles drawn the last frame */
  triangles = 0

  private source: BufferGeometry
  private geometry: BufferGeometry
  private index: BufferAttribute
  private selected: Uint32Array
  private previous: Uint32Array
  private previousCount = -1
  private view: LodView = {
    x: 0,
    y: 0,
    z: 0,
    pixelsPerUnit: 1,
    orthographic: false,
    threshold: 1,
  }

  private frustum = new Frustum()
  private material?: Material | Material[]
  private clusters?: BufferGeometry

  constructor(mesh: Mesh, dag: ClusterDag) {
    this.mesh = mesh
    this.dag = dag
    this.source = mesh.geometry

    const geometry = new BufferGeometry()
    for (const [name, attribute] of Object.entries(this.source.attributes))
      geometry.setAttribute(name, attribute)
    if (!this.source.boundingSphere)
      this.source.computeBoundingSphere()
    if (!this.source.boundingBox)
      this.source.computeBoundingBox()
    geometry.boundingSphere = this.source.boundingSphere!.clone()
    geometry.boundingBox = this.source.boundingBox!.clone()
    this.index = new BufferAttribute(new Uint32Array(dag.indices.length), 1).setUsage(DynamicDrawUsage)
    geometry.setIndex(this.index)
    geometry.setDrawRange(0, 0)
    this.geometry = geometry

    this.selected = new Uint32Array(dag.clusterCount)
    this.previous = new Uint32Array(dag.clusterCount)
    mesh.geometry = geometry
    active.add(this)
  }

  /** The triangles the mesh has at full detail */
  get sourceTriangles(): number {
    return this.dag.sourceIndexCount / 3
  }

  /** Picks the clusters to draw from `camera`, `height` pixels high */
  update(camera: Camera, height: number) {
    const { mesh, view } = this
    mesh.updateWorldMatrix(true, false)
    matrix.copy(mesh.matrixWorld).invert()
    cameraPosition.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(matrix)
    view.x = cameraPosition.x
    view.y = cameraPosition.y
    view.z = cameraPosition.z
    view.threshold = this.errorPixels

    if (camera instanceof OrthographicCamera) {
      view.orthographic = true
      // Errors are in the mesh's units, its scale turns them into the world's
      view.pixelsPerUnit = height * camera.zoom / (camera.top - camera.bottom) * mesh.matrixWorld.getMaxScaleOnAxis()
    }
    else {
      view.orthographic = false
      const fov = camera instanceof PerspectiveCamera
        ? camera.fov
        : 50
      const zoom = camera instanceof PerspectiveCamera
        ? camera.zoom
        : 1
      // Distances and errors are both in the mesh's units, so its scale cancels out
      view.pixelsPerUnit = height * zoom / (2 * Math.tan(fov * Math.PI / 360))
    }

    // Clusters out of view can still cast a shadow into it
    if (mesh.castShadow) {
      view.frustum = undefined
    }
    else {
      matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld)
      this.frustum.setFromProjectionMatrix(matrix, camera.coordinateSystem, camera.reversedDepth)
      view.frustum = this.frustum
    }

    const count = selectClusters(this.dag, view, this.selected)
    if (!this.changed(count) && !!this.clusters === autoLodDebug.showClusters)
      return
    this.previous.set(this.selected.subarray(0, count))
    this.previousCount = count
    this.upload(count)
  }

  private changed(count: number): boolean {
    if (count !== this.previousCount)
      return true
    for (let i = 0; i < count; i++) {
      if (this.selected[i] !== this.previous[i])
        return true
    }
    return false
  }

  private upload(count: number) {
    const { dag, index } = this
    const array = index.array as Uint32Array
    let at = 0
    for (let s = 0; s < count; s++) {
      const c = this.selected[s]!
      const start = dag.indexStart[c]!
      array.set(dag.indices.subarray(start, start + dag.indexCount[c]!), at)
      at += dag.indexCount[c]!
    }
    index.clearUpdateRanges()
    index.addUpdateRange(0, at)
    index.needsUpdate = true
    this.geometry.setDrawRange(0, at)
    this.triangles = at / 3

    if (autoLodDebug.showClusters)
      this.showClusters(count)
    else
      this.hideClusters()
  }

  /** Draws the chosen clusters in a colour each, so the levels and their borders show */
  private showClusters(count: number) {
    const position = this.source.getAttribute('position')
    const positions = new Float32Array(this.triangles * 9)
    const colors = new Float32Array(this.triangles * 9)
    let at = 0
    for (let s = 0; s < count; s++) {
      const c = this.selected[s]!
      color.setHSL((c * 0.618034) % 1, 0.65, 0.35 + (this.dag.level[c]! % 4) * 0.1)
      const start = this.dag.indexStart[c]!
      for (let k = start; k < start + this.dag.indexCount[c]!; k++) {
        const v = this.dag.indices[k]!
        positions[at] = position.getX(v)
        positions[at + 1] = position.getY(v)
        positions[at + 2] = position.getZ(v)
        colors[at] = color.r
        colors[at + 1] = color.g
        colors[at + 2] = color.b
        at += 3
      }
    }

    this.clusters?.dispose()
    this.clusters = new BufferGeometry()
    this.clusters.setAttribute('position', new BufferAttribute(positions, 3))
    this.clusters.setAttribute('color', new BufferAttribute(colors, 3))
    this.clusters.boundingSphere = this.geometry.boundingSphere
    this.clusters.boundingBox = this.geometry.boundingBox
    this.material ??= this.mesh.material
    this.mesh.material = clustersMaterial
    this.mesh.geometry = this.clusters
  }

  private hideClusters() {
    if (!this.clusters)
      return
    this.clusters.dispose()
    this.clusters = undefined
    this.mesh.geometry = this.geometry
    if (this.material)
      this.mesh.material = this.material
    this.material = undefined
  }

  /** Back to the mesh's own geometry, at full detail */
  dispose() {
    this.hideClusters()
    this.mesh.geometry = this.source
    // Disposing frees the GPU buffers of every attribute it has: the vertex ones are the source's, still in use
    for (const name of Object.keys(this.geometry.attributes))
      this.geometry.deleteAttribute(name)
    this.geometry.dispose()
    active.delete(this)
  }
}

function visible(mesh: Mesh): boolean {
  for (let object: Mesh['parent'] | Mesh = mesh; object; object = object.parent) {
    if (!object.visible)
      return false
  }
  return true
}

/** Picks every Auto LOD mesh's clusters for this frame. The renderer calls it before drawing */
export function updateAutoLod(camera: Camera, height: number) {
  if (!active.size)
    return
  camera.updateWorldMatrix(true, false)
  for (const lod of active) {
    if (visible(lod.mesh))
      lod.update(camera, height)
  }
}

/** The triangles Auto LOD meshes drew the last frame, and how many they have at full detail */
export function autoLodStats(): { meshes: number, triangles: number, sourceTriangles: number } {
  let triangles = 0
  let sourceTriangles = 0
  for (const lod of active) {
    triangles += lod.triangles
    sourceTriangles += lod.sourceTriangles
  }
  return { meshes: active.size, triangles, sourceTriangles }
}
