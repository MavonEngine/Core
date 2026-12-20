import type { BufferGeometry, Material, Object3D } from 'three'
import type { ModelLod } from '../../AutoLod/instancedLod'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SceneObjectData } from '../../Scene/types'
import type { VegetationLayer } from '../vegetation'
import type { WaterSurface } from '../waterSurfaces'
import type { FoliageChunk, FoliageProps } from './foliageData'
import type { VegetationEntry } from './vegetationGroupData'
import { Box3, Group, InstancedMesh, Matrix4, Mesh, Vector3 } from 'three'
import { allowedLodError, cameraPixelsPerUnit, INSTANCED_LOD_PIXELS, loadModelLod } from '../../AutoLod/instancedLod'
import { modelLodSettings } from '../../AutoLod/modelLodSettings'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { swayingMaterial } from '../../Scatter/scatterWind'
import { seededRandom } from '../../Terrain/codec'
import { GroundSampler, groundSignature, terrainsUnder } from '../../Terrain/ground'
import GameObject from '../../World/GameObject'
import { DensityMap, densityResolution } from '../Grass/grassData'
import { slider } from '../Sky/props'
import { retainWindField } from '../Sky/windFieldNode'
import { worldWaters } from '../waterSurfaces'
import { buildFoliageChunk, entrySalt, FOLIAGE_CHUNK, foliageChunksPerSide, foliagePropsFrom } from './foliageData'
import { modelPieces } from './modelPieces'
import { vegetationEntriesFrom } from './vegetationGroupData'

/** Chunks built per frame at most, so walking into a forest doesn't stall a frame */
const BUILDS_PER_FRAME = 2
/** Share of the models the far chunks draw */
const FAR_SHARE = 0.4
/** Seconds between checks whether a terrain or water under it changed */
const GROUND_CHECK = 0.5

/** A part of a model: a mesh in it, where it sits in the model, and the material it's drawn with */
interface Part {
  geometry: BufferGeometry
  material: Material | Material[]
  matrix: Matrix4
  /** How much larger the part is drawn than its geometry, by its place in the model */
  scale: number
}

/** An entry's model as foliage draws it: what each plant can be (the whole model, or one of its pieces), and the materials made for them */
interface Look {
  /** Each a plant's parts */
  variants: Part[][]
  own: Material[]
  /** The model's levels of detail, once loaded, for an entry with Auto LOD */
  lod?: ModelLod
}

/** What a chunk draws of one entry */
interface ChunkEntry {
  models: FoliageChunk
  /** Each with how many plants it holds, all drawn near the camera, and the part of the model it draws */
  meshes: { mesh: InstancedMesh, count: number, part: Part }[]
}

interface Chunk {
  cx: number
  cz: number
  /** By entry */
  entries: (ChunkEntry | undefined)[]
  dirty: boolean
}

/**
 * Foliage: the models of a vegetation group (vegetationGroupData.ts: plants, trees, rocks, e.g. imported from Poly Haven
 * or ambientCG) grown over a square as thick as its density map says, painted with the Vegetation brushes. Each model
 * grows as its entry says: how many, how large, on which slopes, bending in the wind or not. Drawn in chunks around the
 * camera, one instanced mesh per chunk and part of a model: every model near the camera, a share of them further out, up
 * to its entry's `maxDistance`.
 *
 * Like grass, it works on its own and with the other systems when they're in the scene:
 *   - a Terrain: the models stand on it, leaning with its slope as much as their entry says
 *   - Water: nothing grows below its surface
 *   - the Wind: models with `wind` above 0 bend with the wind field, more towards their tops, gusts rolling across
 */
export default class Foliage extends WithEditorHelper(GameObject) implements VegetationLayer {
  readonly props: FoliageProps
  map: DensityMap
  readonly group = new Group()
  private chunks = new Map<string, Chunk>()
  /** By entry; undefined while its model isn't loaded */
  private looks: (Look | undefined)[] = []
  private ground?: GroundSampler
  private waters: WaterSurface[] = []
  private groundKey = ''
  private groundCheck = 0
  private encoded?: string | null
  private releaseWind?: () => void
  private onFrame = (delta: number) => this.frame(delta)
  private onAssets = () => {
    if (this.props.entries.some((entry, i) => !this.looks[i] && this.modelOf(entry)))
      this.rebuildLooks()
  }

  constructor(data: Pick<SceneObjectData, 'transform' | 'props'>) {
    const position = new Vector3(...data.transform.position)
    super(undefined, position)
    this.props = foliagePropsFrom(data.props)
    this.map = DensityMap.fromProps(this.props)

    this.group.name = this.label
    Game.instance().scene.add(this.group)
    Game.instance().on('beforeRender', this.onFrame)
    // Models loaded later, e.g. imported in the editor
    const resources = Game.instance().resources
    resources.on('assetsAdded', this.onAssets)
    resources.on('loaded', this.onAssets)
    this.rebuildLooks()

    this.registerEditorHelper(position, this.label, {
      onMove: (delta) => {
        this.position.add(delta)
        this.markAllDirty()
      },
      properties: this.properties(),
    })
  }

  private get label(): string {
    return this.props.group
      ? `Foliage (${this.props.group})`
      : 'Foliage'
  }

  /** The props to save, the density map encoded (only again once it changed) */
  sceneProps(): Record<string, unknown> {
    if (this.encoded === undefined)
      this.encoded = this.map.encode() ?? null
    const props: Record<string, unknown> = {
      ...structuredClone(this.props),
    }
    delete props.density
    if (this.encoded)
      props.density = this.encoded
    return props
  }

  /** What logging it shows: its settings, not its models */
  toJSON(): Record<string, unknown> {
    return {
      prefab: 'Foliage',
      group: this.props.group,
      models: this.props.entries.map(e => e.model),
      size: this.props.size,
    }
  }

  /** How many plants it has grown in the chunks around the camera, by entry (some drawn only near it) */
  get drawn(): number[] {
    return this.props.entries.map((_, i) => {
      let n = 0
      for (const chunk of this.chunks.values())
        n += chunk.entries[i]?.models.count ?? 0
      return n
    })
  }

  /**
   * Its group's entries, changed in the editor: the models grow anew with them. Whether anything changed. Models only
   * look new when the models or how much they bend changed
   */
  setEntries(entries: VegetationEntry[]): boolean {
    const next = vegetationEntriesFrom(structuredClone(entries))
    if (JSON.stringify(next) === JSON.stringify(this.props.entries))
      return false
    const looks = (list: VegetationEntry[]) => JSON.stringify(list.map(e => [e.model, e.wind, e.split]))
    const relook = looks(next) !== looks(this.props.entries)
    this.props.entries = next
    if (relook)
      this.rebuildLooks()
    else
      this.markAllDirty()
    this.loadCuts()
    return true
  }

  // --- VegetationLayer: the Vegetation brushes paint through these ---

  covers(point: Vector3): boolean {
    const half = this.props.size / 2
    return Math.abs(point.x - this.position.x) <= half && Math.abs(point.z - this.position.z) <= half
  }

  paint(center: Vector3, radius: number, strength: number, falloff: number, erase: boolean): void {
    const area = this.map.paint(center.x - this.position.x, center.z - this.position.z, radius, strength, falloff, erase)
    if (area)
      this.densityChanged(area)
  }

  snapshot(): unknown {
    return this.map.data.slice()
  }

  restore(snapshot: unknown): void {
    if (snapshot instanceof Uint8Array && snapshot.length === this.map.data.length) {
      this.map.data.set(snapshot)
      this.densityChanged()
    }
  }

  /** Grow over the whole square, or clear it */
  fill(density: number): void {
    this.map.data.fill(Math.round(Math.min(1, Math.max(0, density)) * 255))
    this.densityChanged()
  }

  /** The density map changed, in a local square [minX, minZ, maxX, maxZ] or all of it: those chunks are built again */
  private densityChanged(area?: [number, number, number, number]) {
    this.encoded = undefined
    if (!area) {
      this.markAllDirty()
      return
    }
    const half = this.props.size / 2
    for (const chunk of this.chunks.values()) {
      const x0 = -half + chunk.cx * FOLIAGE_CHUNK
      const z0 = -half + chunk.cz * FOLIAGE_CHUNK
      if (x0 <= area[2] && x0 + FOLIAGE_CHUNK >= area[0] && z0 <= area[3] && z0 + FOLIAGE_CHUNK >= area[1])
        chunk.dirty = true
    }
  }

  private markAllDirty() {
    for (const chunk of this.chunks.values())
      chunk.dirty = true
  }

  private resize(size: number, cellSize: number) {
    this.props.size = size
    this.props.cellSize = cellSize
    this.map = this.map.resample(densityResolution(size, cellSize), size)
    this.encoded = undefined
    this.dropChunks()
  }

  private modelOf(entry: VegetationEntry): Object3D | undefined {
    const item = Game.instance().resources.items[entry.model] as { scene?: Object3D } | undefined
    return item?.scene
  }

  /** Each entry's model, its parts and their materials, anew: when models load, or the entries' models or wind change */
  private rebuildLooks() {
    this.dropChunks()
    this.disposeLooks()
    this.looks = this.props.entries.map(entry => this.lookOf(entry))
    if (this.props.entries.some((entry, i) => entry.wind > 0 && this.looks[i]))
      this.releaseWind = retainWindField()
    this.loadCuts()
  }

  /** The levels of detail of the models of entries with Auto LOD, into their looks once loaded */
  private loadCuts() {
    this.props.entries.forEach((entry, i) => {
      const look = this.looks[i]
      if (!entry.autoLod || !look || look.lod)
        return
      void loadModelLod(entry.model)?.then((lod) => {
        look.lod = lod
      }, () => {})
    })
  }

  private lookOf(entry: VegetationEntry): Look | undefined {
    const scene = this.modelOf(entry)
    if (!scene)
      return undefined
    scene.updateMatrixWorld(true)
    const root = new Matrix4().copy(scene.matrixWorld).invert()
    const own: Material[] = []
    // Split: each piece a plant of its own, moved so it stands on the origin as the whole model would
    const pieces = entry.split
      ? modelPieces(scene)
      : []
    const variants = (pieces.length
      ? pieces
      : [scene]).map((piece) => {
      const box = new Box3().setFromObject(piece).applyMatrix4(root)
      const toOrigin = new Matrix4()
      if (pieces.length && !box.isEmpty())
        toOrigin.makeTranslation(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2)
      const bottom = pieces.length
        ? 0
        : box.min.y
      const parts: Part[] = []
      piece.traverse((o) => {
        if (!(o instanceof Mesh) || o instanceof InstancedMesh)
          return
        const mesh = o as Mesh
        const matrix = mesh.matrixWorld.clone().premultiply(root).premultiply(toOrigin)
        const sway = (m: Material) => {
          if (!entry.wind || box.isEmpty())
            return m
          const copy = swayingMaterial(m, {
            partMatrix: matrix,
            bottom,
            height: box.max.y - box.min.y,
            wind: entry.wind,
          })
          if (!copy)
            return m
          own.push(copy)
          return copy
        }
        parts.push({
          geometry: mesh.geometry,
          material: Array.isArray(mesh.material)
            ? mesh.material.map(sway)
            : sway(mesh.material),
          matrix,
          scale: matrix.getMaxScaleOnAxis(),
        })
      })
      return parts
    }).filter(parts => parts.length)
    return { variants, own }
  }

  private disposeLooks() {
    for (const look of this.looks)
      look?.own.forEach(m => m.dispose())
    this.looks = []
    this.releaseWind?.()
    this.releaseWind = undefined
  }

  private frame(delta: number) {
    // The ground under it: built again when a terrain or water comes, goes, moves or is reshaped
    this.groundCheck -= delta
    if (this.groundCheck <= 0) {
      this.groundCheck = GROUND_CHECK
      this.waters = worldWaters()
      // Only the terrains under its own square: one coming or going elsewhere leaves it as it is
      const terrains = terrainsUnder(this.position.x, this.position.z, this.props.size)
      const key = groundSignature(terrains) + this.waters.map(w => w.signature).join('|')
      if (key !== this.groundKey) {
        this.groundKey = key
        this.ground = new GroundSampler(terrains)
        this.markAllDirty()
      }
    }
    if (this.props.entries.length)
      this.updateChunks()
  }

  /** The chunks around the camera: built, drawn whole or in part, or dropped once out of reach of every entry */
  private updateChunks() {
    const p = this.props
    const camera = Game.instance().camera.worldPosition
    const half = p.size / 2
    const n = foliageChunksPerSide(p.size)
    const farthest = Math.max(...p.entries.map(e => e.maxDistance))
    const reach = farthest + FOLIAGE_CHUNK
    const lx = camera.x - this.position.x + half
    const lz = camera.z - this.position.z + half
    const c0 = Math.max(0, Math.floor((lx - reach) / FOLIAGE_CHUNK))
    const c1 = Math.min(n - 1, Math.floor((lx + reach) / FOLIAGE_CHUNK))
    const r0 = Math.max(0, Math.floor((lz - reach) / FOLIAGE_CHUNK))
    const r1 = Math.min(n - 1, Math.floor((lz + reach) / FOLIAGE_CHUNK))
    const wanted = new Set<string>()
    let builds = 0
    const pixelsPerUnit = cameraPixelsPerUnit()

    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const x = this.position.x - half + (cx + 0.5) * FOLIAGE_CHUNK
        const z = this.position.z - half + (cz + 0.5) * FOLIAGE_CHUNK
        const distance = Math.max(0, Math.hypot(x - camera.x, z - camera.z) - FOLIAGE_CHUNK * 0.71)
        if (distance > farthest)
          continue
        const key = `${cx},${cz}`
        wanted.add(key)
        let chunk = this.chunks.get(key)
        if (!chunk) {
          chunk = { cx, cz, entries: [], dirty: true }
          this.chunks.set(key, chunk)
        }
        if (chunk.dirty && builds < BUILDS_PER_FRAME) {
          this.buildChunk(chunk)
          builds++
        }
        p.entries.forEach((entry, i) => {
          const drawn = chunk.entries[i]
          if (!drawn)
            return
          const share = distance > entry.maxDistance
            ? 0
            : distance > entry.lodDistance
              ? FAR_SHARE
              : 1
          const lod = entry.autoLod
            ? this.looks[i]?.lod
            : undefined
          // The model's cap on its detail, as set on it (follows changes)
          const maxTriangles = modelLodSettings(entry.model).maxTriangles
          for (const { mesh, count, part } of drawn.meshes) {
            mesh.count = Math.ceil(count * share)
            mesh.visible = mesh.count > 0
            // Auto LOD: the chunk's plants as coarse as its nearest point allows, sized as the largest of them
            const levels = lod?.cuts(part.geometry, maxTriangles)
            const geometry = levels
              ? levels.pick(allowedLodError(distance, entry.scale[1] * part.scale, pixelsPerUnit, (entry.lodErrorPixels ?? INSTANCED_LOD_PIXELS) / (entry.lodScale ?? 1)))
              : part.geometry
            if (mesh.geometry !== geometry)
              mesh.geometry = geometry
          }
        })
      }
    }
    for (const [key, chunk] of this.chunks) {
      if (!wanted.has(key)) {
        this.disposeChunk(chunk)
        this.chunks.delete(key)
      }
    }
  }

  private buildChunk(chunk: Chunk) {
    chunk.dirty = false
    this.disposeChunk(chunk)
    const ground = this.ground && !this.ground.empty
      ? this.ground
      : undefined
    const waters = this.waters
    const height = (x: number, z: number) => {
      const y = ground?.heightAt(x, z)
      const at = y ?? this.position.y
      for (const water of waters) {
        const surface = water.surfaceAt(x, z)
        if (surface !== undefined && at < surface)
          return null
      }
      return y
    }
    const instance = new Matrix4()
    chunk.entries = this.props.entries.map((entry, i) => {
      const look = this.looks[i]
      if (!look?.variants.length)
        return undefined
      const models = buildFoliageChunk(this.map, this.props, entry, entrySalt(entry.model), chunk.cx, chunk.cz, this.position, ground || waters.length
        ? height
        : undefined)
      if (!models.count)
        return undefined
      // Each plant one of the variants, at random (the same every time for the chunk)
      const variants = look.variants.length
      const which = new Uint16Array(models.count)
      const counts = new Uint32Array(variants)
      const random = seededRandom((entrySalt(entry.model) ^ Math.imul(chunk.cx + 1, 73856093) ^ Math.imul(chunk.cz + 1, 19349663)) >>> 0)
      for (let m = 0; m < models.count; m++) {
        which[m] = Math.min(variants - 1, Math.floor(random() * variants))
        counts[which[m]!]!++
      }
      const meshes: ChunkEntry['meshes'] = []
      look.variants.forEach((parts, v) => {
        const count = counts[v]!
        if (!count)
          return
        for (const part of parts) {
          const mesh = new InstancedMesh(part.geometry, part.material, count)
          const array = mesh.instanceMatrix.array as Float32Array
          let n = 0
          for (let m = 0; m < models.count; m++) {
            if (which[m] === v)
              instance.fromArray(models.matrices, m * 16).multiply(part.matrix).toArray(array, n++ * 16)
          }
          mesh.instanceMatrix.needsUpdate = true
          mesh.computeBoundingBox()
          mesh.computeBoundingSphere()
          mesh.castShadow = entry.castShadow
          mesh.receiveShadow = entry.receiveShadow
          // Not picked by the editor's clicks or brushes: it's selected by its helper
          mesh.raycast = () => {}
          mesh.userData.isEditorInternal = true
          this.group.add(mesh)
          meshes.push({ mesh, count, part })
        }
      })
      return { models, meshes }
    })
  }

  private disposeChunk(chunk: Chunk) {
    for (const drawn of chunk.entries) {
      for (const { mesh } of drawn?.meshes ?? []) {
        mesh.removeFromParent()
        // The model's geometry and materials are shared: only the instance data goes
        mesh.dispose()
      }
    }
    chunk.entries = []
  }

  private dropChunks() {
    for (const chunk of this.chunks.values())
      this.disposeChunk(chunk)
    this.chunks.clear()
  }

  private properties(): PropertyField[] {
    const p = this.props
    return [
      {
        type: 'select',
        label: 'density map',
        options: () => [
          { value: '', label: 'Paint with the Vegetation brush…' },
          { value: 'fill', label: 'Fill all' },
          { value: 'clear', label: 'Clear all' },
        ],
        getValue: () => '',
        setValue: v => v && this.fill(v === 'fill'
          ? 1
          : 0),
      },
      slider('size (m)', 2, 2048, 1, () => p.size, v => this.resize(v, p.cellSize)),
      slider('cell size (m)', 0.1, 8, 0.05, () => p.cellSize, v => this.resize(p.size, v)),
      slider('seed', 1, 1000, 1, () => p.seed, (v) => {
        p.seed = v
        this.markAllDirty()
      }),
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    Game.instance().off('beforeRender', this.onFrame)
    const resources = Game.instance().resources
    resources.off?.('assetsAdded', this.onAssets)
    resources.off?.('loaded', this.onAssets)
    this.dropChunks()
    this.disposeLooks()
    this.group.removeFromParent()
    super.destroy()
  }
}
