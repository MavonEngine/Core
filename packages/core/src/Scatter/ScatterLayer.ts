import type { Collider } from '@dimforge/rapier3d-compat'
import type { BufferGeometry, Material } from 'three'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { LodCuts } from '../AutoLod/lodCuts'
import type { PropertyField } from '../Editor/EditorHelper'
import type { SceneObjectData } from '../Scene/types'
import type { ScatterBrushEntry } from './scatterBrush'
import type { ScatterGroup, ScatterInstance, ScatterLayerProps } from './scatterData'
import { Box3, Group, InstancedMesh, Matrix4, Mesh, Quaternion, Vector3 } from 'three'
import { allowedLodError, cameraPixelsPerUnit, INSTANCED_LOD_PIXELS, loadModelLod } from '../AutoLod/instancedLod'
import { modelLodSettings } from '../AutoLod/modelLodSettings'
import { WithEditorHelper } from '../Editor/WithEditorHelper'
import Game from '../Game'
import { retainWindField } from '../Prefab/Sky/windFieldNode'
import GameObject from '../World/GameObject'
import {
  buildScatterColliders,
  colliderFromBounds,
  INSTANCE_STRIDE,
  instanceCount,
  pushInstance,
  readInstance,
  removeColliders,
  scatterPropsFrom,
  serializeScatterProps,
} from './scatterData'
import { swayingMaterial } from './scatterWind'

interface Part {
  geometry: BufferGeometry
  material: Material | Material[]
  /** Where the part sits in the model */
  matrix: Matrix4
  castShadow: boolean
}

interface Render {
  meshes: InstancedMesh[]
  capacity: number
  /** The wind its materials were made for: 0 the model's own, else swaying copies (made here, freed with it) */
  wind: number
  ownMaterials: Material[]
  /**
   * Auto LOD: per part, its levels of detail and a mesh for each level past the first (the part's own mesh draws the
   * full detail). Instances move between them by their distance to the camera
   */
  lod?: { cuts: (LodCuts | undefined)[], levels: InstancedMesh[][] }
  /** The instances need sorting into the levels again, e.g. after painting */
  lodDirty?: boolean
  lodRequested?: boolean
  /** The model's cap on its detail the levels were made for */
  lodCap?: number
}

/** Metres the camera moves before instances move between levels of detail */
const LOD_MOVE = 0.5

/** Marks the meshes of scatter layers, so brushes don't paint onto the instances they painted */
export const SCATTER_MESH_FLAG = 'scatterInstances'

/**
 * Assets painted with a scatter brush, on the client: one InstancedMesh per part of each asset. Instances are kept
 * relative to the layer, which sits at the origin unless moved. Call `commit()` after a stroke so the colliders
 * catch up.
 */
export default class ScatterLayer extends WithEditorHelper(GameObject) {
  instance: Group
  readonly props: ScatterLayerProps
  private renders = new Map<string, Render>()
  private colliders: Collider[] = []
  private colliderMatrix?: Matrix4
  private dataVersion = 0
  private colliderVersion = -1
  private offAssets?: () => void
  /** What the groups encode to, kept until they change */
  private encoded?: Record<string, unknown>
  private pendingRefresh = new Set<string>()
  /** Keeps the wind texture drawn while vegetation here sways */
  private releaseWind?: () => void
  /** Where the camera was, in the layer's space, when instances last moved between levels of detail */
  private lodCamera = new Vector3(Infinity, Infinity, Infinity)

  constructor(data: SceneObjectData) {
    super(undefined, new Vector3(...data.transform.position))
    this.props = scatterPropsFrom(data.props)
    this.instance = new Group()
    this.instance.name = 'Scatter layer'
    this.instance.position.copy(this.position)
    Game.instance().scene.add(this.instance)

    this.props.groups.forEach(group => this.refresh(group.asset))

    // Models loaded later, e.g. imported in the editor
    const resources = Game.instance().resources
    const onAssets = () => this.props.groups.forEach((group) => {
      if (!this.renders.has(group.asset))
        this.refresh(group.asset)
    })
    resources.on('assetsAdded', onAssets)
    resources.on('loaded', onAssets)
    this.offAssets = () => {
      resources.off?.('assetsAdded', onAssets)
      resources.off?.('loaded', onAssets)
    }

    this.registerEditorHelper(this.position.clone(), 'Scatter layer', {
      onMove: delta => this.instance.position.add(delta),
      properties: this.properties(),
    })
    this.tagWithHelper(this.instance)
  }

  get groups(): ScatterGroup[] {
    return this.props.groups
  }

  group(asset: string): ScatterGroup | undefined {
    return this.props.groups.find(g => g.asset === asset)
  }

  /** The model of an asset, when it is loaded */
  model(asset: string): GLTF | undefined {
    const item = Game.instance().resources.items[asset] as unknown as GLTF | undefined
    return item && 'scene' in item
      ? item
      : undefined
  }

  /** An asset's model bounds, as [min, max], measured once */
  private bounds = new Map<string, [[number, number, number], [number, number, number]] | null>()

  private boundsOf(asset: string): [[number, number, number], [number, number, number]] | undefined {
    if (!this.bounds.has(asset)) {
      const model = this.model(asset)
      if (!model)
        return undefined
      model.scene.updateMatrixWorld(true)
      const box = new Box3().setFromObject(model.scene)
      this.bounds.set(asset, box.isEmpty()
        ? null
        : [
            box.min.toArray(),
            box.max.toArray(),
          ])
    }
    return this.bounds.get(asset) ?? undefined
  }

  /** The settings a brush entry gives its asset's group: collision, the collider fitted to the model, shadows */
  private settingsOf(entry: ScatterBrushEntry): Omit<ScatterGroup, 'asset' | 'instances'> {
    const bounds = this.boundsOf(entry.asset)
    return {
      collision: entry.collision,
      collider: bounds
        ? colliderFromBounds(entry.collider.shape, entry.collider.fit, bounds[0], bounds[1])
        : undefined,
      castShadow: entry.castShadow,
      receiveShadow: entry.receiveShadow,
      wind: entry.wind ?? 0,
      // Undefined rather than false when off, so turning it off clears it
      autoLod: entry.autoLod || undefined,
      lodScale: entry.lodScale,
      lodErrorPixels: entry.lodErrorPixels,
    }
  }

  /**
   * The group a brush entry paints into, made the first time. The entry's settings (shadows, collision, collider)
   * apply to the asset's instances already painted too
   */
  ensureGroup(entry: ScatterBrushEntry): ScatterGroup | undefined {
    const existing = this.group(entry.asset)
    if (existing) {
      this.applyEntry(entry)
      return existing
    }
    if (!this.model(entry.asset))
      return undefined
    const group: ScatterGroup = {
      asset: entry.asset,
      ...this.settingsOf(entry),
      instances: [],
    }
    this.props.groups.push(group)
    return group
  }

  /**
   * Give the painted instances of the entry's asset the entry's settings, e.g. after the brush was edited.
   * Returns whether anything changed
   */
  applyEntry(entry: ScatterBrushEntry): boolean {
    const group = this.group(entry.asset)
    if (!group || !this.model(entry.asset))
      return false
    const next = this.settingsOf(entry)
    const same = group.collision === next.collision
      && group.castShadow === next.castShadow
      && group.receiveShadow === next.receiveShadow
      && group.wind === next.wind
      && !!group.autoLod === !!next.autoLod
      && (group.lodScale ?? 1) === (next.lodScale ?? 1)
      && (group.lodErrorPixels ?? 1) === (next.lodErrorPixels ?? 1)
      && JSON.stringify(group.collider) === JSON.stringify(next.collider)
    if (same)
      return false
    this.setGroup(entry.asset, next)
    return true
  }

  /** World transform → the layer's own space */
  toLocal(instance: ScatterInstance): ScatterInstance {
    this.instance.updateMatrixWorld()
    const m = new Matrix4().compose(instance.position, instance.quaternion, instance.scale).premultiply(new Matrix4().copy(this.instance.matrixWorld).invert())
    const out = {
      position: new Vector3(),
      quaternion: new Quaternion(),
      scale: new Vector3(),
    }
    m.decompose(out.position, out.quaternion, out.scale)
    return out
  }

  /** A world point in the layer's own space */
  pointToLocal(point: Vector3): Vector3 {
    this.instance.updateMatrixWorld()
    return this.instance.worldToLocal(point.clone())
  }

  /** Add an instance (in world space) */
  add(asset: string, instance: ScatterInstance): void {
    const group = this.group(asset)
    if (!group)
      return
    pushInstance(group, this.toLocal(instance))
    this.changed(asset)
  }

  /**
   * Is an instance of `asset` (of any, without) closer than `spacing` to a world point. Spacing is kept per asset, so
   * a brush can mix small plants in between larger ones
   */
  crowded(point: Vector3, spacing: number, asset?: string): boolean {
    if (spacing <= 0)
      return false
    const local = this.pointToLocal(point)
    const s2 = spacing * spacing
    for (const group of this.props.groups) {
      if (asset && group.asset !== asset)
        continue
      const d = group.instances
      for (let i = 0; i < d.length; i += INSTANCE_STRIDE) {
        const dx = d[i] - local.x
        const dz = d[i + 2] - local.z
        if (dx * dx + dz * dz < s2 && Math.abs(d[i + 1] - local.y) < spacing * 4)
          return true
      }
    }
    return false
  }

  /** How many instances of an asset (or of all) are within `radius` of a world point, on x and z */
  countWithin(point: Vector3, radius: number, asset?: string): number {
    const local = this.pointToLocal(point)
    const r2 = radius * radius
    let count = 0
    for (const group of this.props.groups) {
      if (asset && group.asset !== asset)
        continue
      const d = group.instances
      for (let i = 0; i < d.length; i += INSTANCE_STRIDE) {
        const dx = d[i] - local.x
        const dz = d[i + 2] - local.z
        if (dx * dx + dz * dz < r2)
          count++
      }
    }
    return count
  }

  /**
   * Remove instances within `radius` of a world point: of the given assets (all without), each with a chance of
   * `fraction`. Returns how many went
   */
  removeWithin(point: Vector3, radius: number, assets?: Set<string>, fraction = 1, random = Math.random): number {
    const local = this.pointToLocal(point)
    const r2 = radius * radius
    let removed = 0
    for (const group of this.props.groups) {
      if (assets && !assets.has(group.asset))
        continue
      const d = group.instances
      const kept: number[] = []
      for (let i = 0; i < d.length; i += INSTANCE_STRIDE) {
        const dx = d[i] - local.x
        const dz = d[i + 2] - local.z
        if (dx * dx + dz * dz < r2 && random() < fraction) {
          removed++
          continue
        }
        for (let k = 0; k < INSTANCE_STRIDE; k++)
          kept.push(d[i + k])
      }
      if (kept.length !== d.length) {
        group.instances = kept
        this.refresh(group.asset)
      }
    }
    if (removed)
      this.changed()
    return removed
  }

  /** Every group's instances, to put back with `restore()` */
  snapshot(): ScatterGroup[] {
    return this.props.groups.map(g => ({
      ...g,
      instances: g.instances.slice(),
    }))
  }

  restore(groups: ScatterGroup[]): void {
    const assets = new Set([
      ...this.props.groups,
      ...groups,
    ].map(g => g.asset))
    this.props.groups.splice(0, this.props.groups.length, ...groups.map(g => ({
      ...g,
      instances: g.instances.slice(),
    })))
    assets.forEach(asset => this.refresh(asset))
    this.changed()
    this.commit()
  }

  /** Change a group's settings, e.g. collision */
  setGroup(asset: string, changes: Partial<Omit<ScatterGroup, 'asset' | 'instances'>>): void {
    const group = this.group(asset)
    if (!group)
      return
    Object.assign(group, changes)
    this.refresh(asset)
    this.changed()
    this.commit()
  }

  /** The data changed; `asset` to redraw that group on the next `flush()` */
  private changed(asset?: string): void {
    this.dataVersion++
    this.encoded = undefined
    if (asset)
      this.pendingRefresh.add(asset)
  }

  /** Redraw the groups that changed since the last call. Runs every update */
  flush(): void {
    if (!this.pendingRefresh.size)
      return
    const assets = [...this.pendingRefresh]
    this.pendingRefresh.clear()
    assets.forEach(asset => this.refresh(asset))
  }

  /** A stroke is done: rebuild the colliders */
  commit(): void {
    this.flush()
    this.syncColliders(true)
  }

  /** The parts of a model, with where each sits in it */
  private parts(asset: string): Part[] | undefined {
    const model = this.model(asset)
    if (!model)
      return undefined
    model.scene.updateMatrixWorld(true)
    const root = new Matrix4().copy(model.scene.matrixWorld).invert()
    const parts: Part[] = []
    model.scene.traverse((o) => {
      if (o instanceof Mesh && !(o instanceof InstancedMesh)) {
        const mesh = o as Mesh
        parts.push({
          geometry: mesh.geometry,
          material: mesh.material,
          matrix: o.matrixWorld.clone().premultiply(root),
          castShadow: o.castShadow,
        })
      }
    })
    return parts
  }

  /** Rebuild an asset's instanced meshes from its group */
  private refresh(asset: string): void {
    const group = this.group(asset)
    const render = this.renders.get(asset)
    const count = group
      ? instanceCount(group)
      : 0
    if (!group || !count) {
      if (render) {
        this.disposeRender(render)
        this.renders.delete(asset)
      }
      this.syncWind()
      return
    }

    const parts = this.parts(asset)
    if (!parts?.length)
      return

    let current = render
    const wind = group.wind ?? 0
    if (!current || current.capacity < count || current.wind !== wind) {
      if (current)
        this.disposeRender(current)
      const capacity = Math.max(16, 2 ** Math.ceil(Math.log2(count)))
      const ownMaterials: Material[] = []
      const bounds = this.boundsOf(asset)
      // Vegetation: its parts in materials that bend in the wind
      const materialOf = (part: Part): Material | Material[] => {
        if (!wind || !bounds)
          return part.material
        const sway = (m: Material) => {
          const copy = swayingMaterial(m, {
            partMatrix: part.matrix,
            bottom: bounds[0][1],
            height: bounds[1][1] - bounds[0][1],
            wind,
          })
          if (!copy)
            return m
          ownMaterials.push(copy)
          return copy
        }
        return Array.isArray(part.material)
          ? part.material.map(sway)
          : sway(part.material)
      }
      current = {
        capacity,
        wind,
        ownMaterials,
        meshes: parts.map((part) => {
          const mesh = new InstancedMesh(part.geometry, materialOf(part), capacity)
          mesh.userData[SCATTER_MESH_FLAG] = true
          mesh.userData.partMatrix = part.matrix
          mesh.frustumCulled = false
          this.instance.add(mesh)
          this.tagWithHelper(mesh)
          return mesh
        }),
      }
      this.renders.set(asset, current)
    }

    const instance = {
      position: new Vector3(),
      quaternion: new Quaternion(),
      scale: new Vector3(),
    }
    const matrix = new Matrix4()
    for (const mesh of current.meshes) {
      const partMatrix = mesh.userData.partMatrix as Matrix4
      for (let i = 0; i < count; i++) {
        readInstance(group, i, instance)
        matrix.compose(instance.position, instance.quaternion, instance.scale).multiply(partMatrix)
        mesh.setMatrixAt(i, matrix)
      }
      mesh.count = count
      mesh.visible = true
      mesh.castShadow = group.castShadow
      mesh.receiveShadow = group.receiveShadow
      mesh.instanceMatrix.needsUpdate = true
      mesh.computeBoundingSphere()
      mesh.computeBoundingBox()
    }
    if (group.autoLod) {
      // The model's cap changed: levels made for the new one
      if (current.lod && current.lodCap !== modelLodSettings(asset).maxTriangles)
        this.dropLod(current)
      current.lodDirty = true
      this.requestLod(asset, current)
    }
    else if (current.lod) {
      this.dropLod(current)
    }
    this.syncWind()
  }

  /** Auto LOD: a mesh per coarser level of each part, once the model's levels of detail are loaded */
  private requestLod(asset: string, render: Render): void {
    if (render.lod || render.lodRequested)
      return
    const loading = loadModelLod(asset)
    if (!loading)
      return
    render.lodRequested = true
    loading.then((lod) => {
      render.lodRequested = false
      if (this.renders.get(asset) !== render || !this.group(asset)?.autoLod || render.lod)
        return
      render.lodCap = modelLodSettings(asset).maxTriangles
      const parts = render.meshes.map(mesh => lod.cuts(mesh.geometry, render.lodCap))
      render.lod = {
        cuts: parts,
        levels: render.meshes.map((full, p) => (parts[p]?.levels.slice(1) ?? []).map((level) => {
          const mesh = new InstancedMesh(level.geometry, full.material, render.capacity)
          mesh.userData[SCATTER_MESH_FLAG] = true
          mesh.userData.partMatrix = full.userData.partMatrix as unknown
          mesh.frustumCulled = false
          mesh.count = 0
          this.instance.add(mesh)
          this.tagWithHelper(mesh)
          return mesh
        })),
      }
      render.lodDirty = true
    }, () => {
      render.lodRequested = false
    })
  }

  /** Auto LOD off: every instance back in the full detail meshes (refresh() just put them there) */
  private dropLod(render: Render): void {
    render.lod?.levels.flat().forEach(mesh => this.disposeMesh(mesh))
    render.lod = undefined
    render.lodDirty = false
  }

  /** Moves instances of Auto LOD groups between levels of detail when the camera moved or they changed */
  private updateLod(): void {
    let any = false
    for (const render of this.renders.values())
      any ||= !!render.lod
    if (!any)
      return
    this.instance.updateMatrixWorld()
    const camera = this.instance.worldToLocal(Game.instance().camera.worldPosition.clone())
    const moved = camera.distanceToSquared(this.lodCamera) > LOD_MOVE * LOD_MOVE
    if (moved)
      this.lodCamera.copy(camera)
    const pixelsPerUnit = cameraPixelsPerUnit()
    for (const [asset, render] of this.renders) {
      const group = this.group(asset)
      if (!render.lod || !group)
        continue
      // The model's cap was changed, e.g. in the editor: all its instances back in full, then levels for the new cap
      if (render.lodCap !== modelLodSettings(asset).maxTriangles) {
        this.refresh(asset)
        continue
      }
      if (moved || render.lodDirty)
        this.sortLod(group, render, camera, pixelsPerUnit)
    }
  }

  /** Puts each instance in the coarsest level of each part its distance allows */
  private sortLod(group: ScatterGroup, render: Render, camera: Vector3, pixelsPerUnit: number): void {
    render.lodDirty = false
    const count = instanceCount(group)
    const bounds = this.boundsOf(group.asset)
    // Measured to the model's nearest point, at most this far from where it stands
    const radius = bounds
      ? new Vector3(...bounds[1]).sub(new Vector3(...bounds[0])).length() / 2
      : 0
    const instance = {
      position: new Vector3(),
      quaternion: new Quaternion(),
      scale: new Vector3(),
    }
    const matrix = new Matrix4()
    render.meshes.forEach((full, p) => {
      const cuts = render.lod!.cuts[p]
      if (!cuts)
        return
      const meshes = [full, ...render.lod!.levels[p]!]
      const counts = meshes.map(() => 0)
      const partMatrix = full.userData.partMatrix as Matrix4
      const partScale = partMatrix.getMaxScaleOnAxis()
      for (let i = 0; i < count; i++) {
        readInstance(group, i, instance)
        const scale = Math.max(instance.scale.x, instance.scale.y, instance.scale.z)
        const distance = instance.position.distanceTo(camera) - radius * scale
        const level = cuts.level(allowedLodError(distance, scale * partScale, pixelsPerUnit, (group.lodErrorPixels ?? INSTANCED_LOD_PIXELS) / (group.lodScale ?? 1)))
        matrix.compose(instance.position, instance.quaternion, instance.scale).multiply(partMatrix)
        meshes[level]!.setMatrixAt(counts[level]!++, matrix)
      }
      meshes.forEach((mesh, level) => {
        mesh.count = counts[level]!
        mesh.visible = mesh.count > 0
        mesh.castShadow = group.castShadow
        mesh.receiveShadow = group.receiveShadow
        mesh.instanceMatrix.needsUpdate = true
      })
    })
  }

  /** An asset's instanced meshes and the materials made for them gone */
  private disposeRender(render: Render): void {
    this.dropLod(render)
    render.meshes.forEach(mesh => this.disposeMesh(mesh))
    render.ownMaterials.forEach(material => material.dispose())
  }

  /** The wind texture kept drawn while any of the layer's groups sway */
  private syncWind(): void {
    const swaying = [
      ...this.renders.values(),
    ].some(render => render.wind > 0)
    if (swaying && !this.releaseWind) {
      this.releaseWind = retainWindField()
    }
    else if (!swaying && this.releaseWind) {
      this.releaseWind()
      this.releaseWind = undefined
    }
  }

  private disposeMesh(mesh: InstancedMesh): void {
    this.instance.remove(mesh)
    // The geometry and material belong to the model
    mesh.dispose()
  }

  private syncColliders(force = false): void {
    const world = Game.instance().physicsWorld
    if (!world) {
      return
    }
    this.instance.updateMatrixWorld()
    const moved = !this.colliderMatrix?.equals(this.instance.matrixWorld)
    if (!force && !moved && this.colliderVersion === this.dataVersion)
      return
    removeColliders(world, this.colliders)
    this.colliders = buildScatterColliders(world, this.props, this.instance.matrixWorld)
    this.colliderMatrix = this.instance.matrixWorld.clone()
    this.colliderVersion = this.dataVersion
  }

  sceneProps(): Record<string, unknown> {
    this.encoded ??= serializeScatterProps(this.props)
    return this.encoded
  }

  /** Turn the colliders of every group on or off */
  setCollision(collision: boolean): void {
    this.props.collision = collision
    this.changed()
    this.commit()
  }

  private properties(): PropertyField[] {
    return [
      {
        type: 'checkbox',
        label: 'collision',
        getValue: () => this.props.collision,
        setValue: v => this.setCollision(v),
      },
    ]
  }

  update(_delta: number): void {
    this.flush()
    this.updateLod()
    // Moving the layer in the editor moves its colliders; painting rebuilds them on commit()
    if (this.colliderVersion === this.dataVersion || this.colliderVersion < 0)
      this.syncColliders(this.colliderVersion < 0)
  }

  override destroy(): void {
    this.offAssets?.()
    this.renders.forEach(render => this.disposeRender(render))
    this.renders.clear()
    this.releaseWind?.()
    this.releaseWind = undefined
    const world = Game.instance().physicsWorld
    if (world)
      removeColliders(world, this.colliders)
    Game.instance().scene.remove(this.instance)
    super.destroy()
  }
}
