import type { BufferGeometry, Vector4 } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SceneObjectData } from '../../Scene/types'
import type { VegetationLayer } from '../vegetation'
import type { WaterSurface } from '../waterSurfaces'
import type { BladeChunk } from './grassBlades'
import type { GrassProps, GrassType } from './grassData'
import { Box3, Color, Group, InstancedBufferAttribute, InstancedBufferGeometry, MathUtils, Mesh, Sphere, Vector3 } from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { collectPushPoints, PushPoints } from '../../Shaders/Nodes/pushPoints'
import { GroundSampler, groundSignature, terrainsUnder } from '../../Terrain/ground'
import GameObject from '../../World/GameObject'
import { skyState } from '../Sky/skyState'
import { retainWindField } from '../Sky/windFieldNode'
import { worldWaters } from '../waterSurfaces'
import { buildBladeChunk, CHUNK_SIZE, chunksPerSide } from './grassBlades'
import { DensityMap, densityResolution, GRASS_DEFAULTS, grassPropsFrom, grassTypeFrom, MAX_GRASS_TYPES, TypeMap } from './grassData'
import { bladeGeometry, flowerGeometry, spikeGeometry } from './grassGeometry'
import { createGrassMaterial, createGrassUniforms, WAVE_LENGTH } from './grassMaterial'

const MAX_PUSH_POINTS = 32
/** Seconds the grass takes to feel (about two thirds of the way) a Wind coming or going */
const WIND_EASE = 1.5

/**
 * Time (ms) a frame spends building grass chunks, every layer's together: once it's spent, the rest wait for the next
 * frame, so walking into a field (or a game's many layers coming in at once) doesn't stall one. At least one is built a
 * frame, the nearest first
 */
const BUILD_BUDGET_MS = 2
const buildBudget = { frame: -1, spent: 0, built: 0 }
/** Share of the blades the far chunks draw */
const FAR_SHARE = 0.35
/** Seconds between checks whether a terrain under the grass changed */
const GROUND_CHECK = 0.5

const _color = new Color()

interface Chunk {
  cx: number
  cz: number
  blades?: BladeChunk
  mesh?: Mesh
  near?: InstancedBufferGeometry
  far?: InstancedBufferGeometry
  /** The heads on its blades, a mesh for each shape it has: as many drawn as stand on the blades drawn */
  heads: { mesh: Mesh, geometry: InstancedBufferGeometry, near: number, far: number }[]
  dirty: boolean
}

/** The blade shapes, shared by every layer: near ones curve, far ones are a single triangle */
let templates: { near: BufferGeometry, far: BufferGeometry, spike: BufferGeometry, flower: BufferGeometry } | undefined

/**
 * Grass: blades over a square, as thick as its density map says, painted with the Vegetation brushes. Drawn in chunks
 * around the camera, full detail near it and fewer, wider blades further out, thinning out at `maxDistance`.
 *
 * It works on its own, and with the other systems when they're in the scene:
 *   - a Terrain: the blades stand on it, and follow it when it's sculpted or moved. Without one they stand at the
 *     layer's height
 *   - Water: nothing grows below its surface
 *   - the Wind: the blades bend with it, gusts rolling across the field. Without one they only sway a little
 *   - the Sun, the Sky, the Atmosphere, the Clouds: it is lit like any material, so their light, shadows and haze reach it
 *   - anything in the world with `getPushPoints()` (PushSource), and `setPushPoints()`: blades are pushed aside around them
 */
export default class Grass extends WithEditorHelper(GameObject) implements VegetationLayer {
  readonly props: GrassProps
  map: DensityMap
  /** Which of its types grows in each cell */
  typeMap: TypeMap
  /** The type the Vegetation brush paints (and the editor's type fields show), an index into `props.types` */
  brushType = 0
  /** Whether the brush paints only the type, leaving the density as it is */
  brushTypeOnly = false
  readonly group = new Group()
  readonly uniforms = createGrassUniforms()
  readonly pushPoints = new PushPoints(MAX_PUSH_POINTS)
  private nearMaterial: MeshStandardNodeMaterial
  private farMaterial: MeshStandardNodeMaterial
  private spikeMaterial: MeshStandardNodeMaterial
  private flowerMaterial: MeshStandardNodeMaterial
  private chunks = new Map<string, Chunk>()
  private extraPushPoints: { position: Vector3, radius: number }[] = []
  private ground?: GroundSampler
  /** The water in the world, which grass doesn't grow under */
  private waters: WaterSurface[] = []
  private groundKey = ''
  private groundCheck = 0
  private encoded?: string | null
  private encodedTypes?: string | null
  private onFrame = (delta: number) => this.frame(delta)
  private releaseWind: () => void

  constructor(data: Pick<SceneObjectData, 'transform' | 'props'>) {
    const position = new Vector3(...data.transform.position)
    super(undefined, position)
    this.props = grassPropsFrom(data.props)
    this.map = DensityMap.fromProps(this.props)
    this.typeMap = TypeMap.fromProps(this.props)
    // Dropped in from the asset list with nothing painted: a patch to start from
    if (!data.props)
      this.map.paint(0, 0, this.props.size * 0.4, 1, 0.5, false)

    templates ??= {
      near: bladeGeometry(5),
      far: bladeGeometry(1),
      spike: spikeGeometry(4),
      flower: flowerGeometry(8),
    }
    this.nearMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1)
    this.farMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1.6)
    this.spikeMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1, 'spike')
    this.flowerMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1, 'flower')
    this.applyLook()

    this.group.name = 'Grass'
    Game.instance().scene.add(this.group)
    Game.instance().on('beforeRender', this.onFrame)
    this.releaseWind = retainWindField()

    this.registerEditorHelper(position, 'Grass', {
      onMove: (delta) => {
        this.position.add(delta)
        this.markAllDirty()
      },
      properties: () => this.properties(),
    })
  }

  /** The props to save, the density and type maps encoded (only again once they changed) */
  sceneProps(): Record<string, unknown> {
    if (this.encoded === undefined)
      this.encoded = this.map.encode() ?? null
    if (this.encodedTypes === undefined)
      this.encodedTypes = this.typeMap.encode() ?? null
    const props: Record<string, unknown> = {
      ...this.props,
      types: structuredClone(this.props.types),
    }
    delete props.density
    delete props.typeMap
    if (this.encoded)
      props.density = this.encoded
    if (this.encodedTypes)
      props.typeMap = this.encodedTypes
    return props
  }

  // --- Its grass types ---

  /** The index of the type called `name`, -1 if it has none */
  typeIndex(name: string): number {
    return this.props.types.findIndex(type => type.name === name)
  }

  /**
   * Its types anew (at least one, at most MAX_GRASS_TYPES), from what each says (grassTypeFrom). Cells of a type it no
   * longer has grow the first
   */
  setTypes(types: Partial<GrassType>[]): void {
    const next = types.slice(0, MAX_GRASS_TYPES).map(type => grassTypeFrom(type as Record<string, unknown>))
    this.props.types = next.length
      ? next
      : [
          grassTypeFrom(),
        ]
    const count = this.props.types.length
    const data = this.typeMap.data
    for (let i = 0; i < data.length; i++) {
      if (data[i]! >= count)
        data[i] = 0
    }
    this.brushType = Math.min(this.brushType, count - 1)
    this.encodedTypes = undefined
    this.applyLook()
    this.markAllDirty()
  }

  /**
   * Grow type `type` (its index, or its name) in a disc around world `center`, the density as it is, with a ragged edge
   * over its outer `falloff` (0 – 1)
   */
  paintType(center: Vector3, radius: number, type: number | string, falloff = 0.4): void {
    const index = typeof type === 'string'
      ? this.typeIndex(type)
      : type
    if (index < 0 || index >= this.props.types.length)
      return
    const area = this.typeMap.paint(center.x - this.position.x, center.z - this.position.z, radius, index, falloff)
    if (area)
      this.typesChanged(area)
  }

  /** Grow type `type` (its index, or its name) over the whole square */
  fillType(type: number | string): void {
    const index = typeof type === 'string'
      ? this.typeIndex(type)
      : type
    if (index < 0 || index >= this.props.types.length)
      return
    this.typeMap.data.fill(index)
    this.typesChanged()
  }

  /** What logging it shows: its settings, not its blades */
  toJSON(): Record<string, unknown> {
    return { prefab: 'Grass', size: this.props.size }
  }

  /** Push points of your own, besides those of the PushSources in the world */
  setPushPoints(points: { position: Vector3, radius: number }[]): void {
    this.extraPushPoints = points
  }

  // --- VegetationLayer: the Vegetation brushes paint through these ---

  covers(point: Vector3): boolean {
    const half = this.props.size / 2
    return Math.abs(point.x - this.position.x) <= half && Math.abs(point.z - this.position.z) <= half
  }

  /** Painting grows the brush's type there too (`brushType`); with `brushTypeOnly` only that, the density as it is */
  paint(center: Vector3, radius: number, strength: number, falloff: number, erase: boolean): void {
    if (!erase)
      this.paintType(center, radius, this.brushType, falloff)
    if (!erase && this.brushTypeOnly)
      return
    const area = this.map.paint(center.x - this.position.x, center.z - this.position.z, radius, strength, falloff, erase)
    if (area)
      this.densityChanged(area)
  }

  snapshot(): unknown {
    return {
      density: this.map.data.slice(),
      types: this.typeMap.data.slice(),
    }
  }

  restore(snapshot: unknown): void {
    const { density, types } = (snapshot ?? {}) as { density?: unknown, types?: unknown }
    if (density instanceof Uint8Array && density.length === this.map.data.length) {
      this.map.data.set(density)
      this.densityChanged()
    }
    if (types instanceof Uint8Array && types.length === this.typeMap.data.length) {
      this.typeMap.data.set(types)
      this.typesChanged()
    }
  }

  /** Grow over the whole square, or clear it */
  fill(density: number): void {
    this.map.data.fill(Math.round(Math.min(1, Math.max(0, density)) * 255))
    this.densityChanged()
  }

  /** The type map changed, as densityChanged */
  private typesChanged(area?: [number, number, number, number]) {
    this.encodedTypes = undefined
    this.chunksChanged(area)
  }

  /** The density map changed, in a local square [minX, minZ, maxX, maxZ] or all of it: those chunks are built again */
  private densityChanged(area?: [number, number, number, number]) {
    this.encoded = undefined
    this.chunksChanged(area)
  }

  private chunksChanged(area?: [number, number, number, number]) {
    if (!area) {
      this.markAllDirty()
      return
    }
    const half = this.props.size / 2
    for (const chunk of this.chunks.values()) {
      const x0 = -half + chunk.cx * CHUNK_SIZE
      const z0 = -half + chunk.cz * CHUNK_SIZE
      if (x0 <= area[2] && x0 + CHUNK_SIZE >= area[0] && z0 <= area[3] && z0 + CHUNK_SIZE >= area[1])
        chunk.dirty = true
    }
  }

  private markAllDirty() {
    for (const chunk of this.chunks.values())
      chunk.dirty = true
  }

  /** A new square or cell size: the density map is stretched over it, the chunks made anew */
  private resize(size: number, cellSize: number) {
    this.props.size = size
    this.props.cellSize = cellSize
    this.map = this.map.resample(densityResolution(size, cellSize), size)
    this.typeMap = this.typeMap.resample(densityResolution(size, cellSize), size)
    this.encoded = undefined
    this.encodedTypes = undefined
    this.dropChunks()
  }

  private applyLook() {
    const u = this.uniforms
    const p = this.props
    u.maxDistance.value = p.maxDistance
    // Each type's look, by its index (linear colours, as the shaders work in)
    p.types.forEach((type, i) => {
      _color.set(type.baseColor)
      ;(u.typeBase.array![i] as Vector4).set(_color.r, _color.g, _color.b, type.colorVariation)
      _color.set(type.tipColor)
      ;(u.typeTip.array![i] as Vector4).set(_color.r, _color.g, _color.b, type.roughness)
      ;(u.typeMotion.array![i] as Vector4).set(type.windResponse, type.sway, type.translucency, 0)
      _color.set(type.headColor)
      ;(u.typeHead.array![i] as Vector4).set(_color.r, _color.g, _color.b, type.headLength)
      _color.set(type.headCenterColor)
      ;(u.typeHeadCentre.array![i] as Vector4).set(_color.r, _color.g, _color.b, type.headWidth)
    })
    for (const chunk of this.chunks.values()) {
      for (const mesh of [
        chunk.mesh,
        ...chunk.heads.map(head => head.mesh),
      ]) {
        if (!mesh)
          continue
        mesh.castShadow = p.castShadow
        mesh.receiveShadow = p.receiveShadow
      }
    }
  }

  private frame(delta: number) {
    const u = this.uniforms
    u.time.value += delta
    // The wind, place by place, drawn around the camera once a frame for every grass layer. The grass eases into a Wind
    // coming or going rather than snapping to it
    u.windShare.value += ((skyState.wind ? 1 : 0) - u.windShare.value) * (1 - Math.exp(-delta / WIND_EASE))
    // The waves go the way the Wind is set to blow (not its wandering now: turning them would swing the waves far from
    // the origin about it), as far as the air moved this frame
    const wind = skyState.wind
    if (wind) {
      const from = MathUtils.degToRad(wind.from)
      u.waveDirection.value.set(-Math.sin(from), Math.cos(from))
    }
    u.wavePhase.value = (u.wavePhase.value + skyState.windVelocity.length() * u.windShare.value * delta) % WAVE_LENGTH
    const world = Game.instance().world?.entities.items.values() ?? []
    this.pushPoints.set(collectPushPoints(world, this.extraPushPoints, MAX_PUSH_POINTS))

    // The ground under it: built again when a terrain comes, goes, moves or is sculpted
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

    this.updateChunks()
  }

  /** The chunks around the camera: built, drawn near or far, or dropped once out of reach */
  private updateChunks() {
    const p = this.props
    const camera = Game.instance().camera.worldPosition
    const half = p.size / 2
    const n = chunksPerSide(p.size)
    const reach = p.maxDistance + CHUNK_SIZE
    const lx = camera.x - this.position.x + half
    const lz = camera.z - this.position.z + half
    const c0 = Math.max(0, Math.floor((lx - reach) / CHUNK_SIZE))
    const c1 = Math.min(n - 1, Math.floor((lx + reach) / CHUNK_SIZE))
    const r0 = Math.max(0, Math.floor((lz - reach) / CHUNK_SIZE))
    const r1 = Math.min(n - 1, Math.floor((lz + reach) / CHUNK_SIZE))
    const wanted = new Set<string>()
    const toBuild: { chunk: Chunk, distance: number }[] = []
    const centre = new Vector3()

    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        centre.set(this.position.x - half + (cx + 0.5) * CHUNK_SIZE, camera.y, this.position.z - half + (cz + 0.5) * CHUNK_SIZE)
        const distance = Math.max(0, Math.hypot(centre.x - camera.x, centre.z - camera.z) - CHUNK_SIZE * 0.71)
        if (distance > p.maxDistance)
          continue
        const key = `${cx},${cz}`
        wanted.add(key)
        let chunk = this.chunks.get(key)
        if (!chunk) {
          chunk = { cx, cz, heads: [], dirty: true }
          this.chunks.set(key, chunk)
        }
        if (chunk.dirty)
          toBuild.push({ chunk, distance })
        else if (chunk.mesh && chunk.blades)
          this.setLod(chunk, distance > p.lodDistance)
      }
    }
    // The nearest first, while the frame's budget lasts
    const frame = Game.instance().renderer.frames
    if (buildBudget.frame !== frame) {
      buildBudget.frame = frame
      buildBudget.spent = 0
      buildBudget.built = 0
    }
    toBuild.sort((a, b) => a.distance - b.distance)
    for (const { chunk, distance } of toBuild) {
      if (buildBudget.built > 0 && buildBudget.spent >= BUILD_BUDGET_MS)
        break
      const started = performance.now()
      this.buildChunk(chunk)
      if (chunk.mesh && chunk.blades)
        this.setLod(chunk, distance > p.lodDistance)
      buildBudget.spent += performance.now() - started
      buildBudget.built++
    }
    // Out of reach: dropped, built again if the camera comes back
    for (const [key, chunk] of this.chunks) {
      if (!wanted.has(key)) {
        this.disposeChunk(chunk)
        this.chunks.delete(key)
      }
    }
  }

  private buildChunk(chunk: Chunk) {
    chunk.dirty = false
    const ground = this.ground && !this.ground.empty
      ? this.ground
      : undefined
    const waters = this.waters
    const height = (x: number, z: number) => {
      const y = ground?.heightAt(x, z)
      const at = y ?? this.position.y
      // Not under water
      for (const water of waters) {
        const surface = water.surfaceAt(x, z)
        if (surface !== undefined && at < surface)
          return null
      }
      return y
    }
    const blades = buildBladeChunk(this.map, this.props, chunk.cx, chunk.cz, this.position, ground || waters.length
      ? height
      : undefined, this.typeMap)
    this.disposeChunk(chunk)
    chunk.blades = blades
    if (!blades.count)
      return

    const offset = new InstancedBufferAttribute(blades.offsets, 3)
    const params = new InstancedBufferAttribute(blades.params, 4)
    const clumps = new InstancedBufferAttribute(blades.clumps, 4)
    // Bounds of the roots, raised by the tallest blade and widened by how far it bends
    const reachUp = Math.max(...this.props.types.map(type => type.height[1]))
    const box = new Box3(
      new Vector3(blades.bounds[0] - reachUp, blades.bounds[1] - 0.1, blades.bounds[2] - reachUp),
      new Vector3(blades.bounds[3] + reachUp, blades.bounds[4] + reachUp, blades.bounds[5] + reachUp),
    )
    const instanced = (template: BufferGeometry, count: number) => {
      const geometry = new InstancedBufferGeometry()
      geometry.index = template.index
      geometry.setAttribute('position', template.getAttribute('position'))
      geometry.setAttribute('uv', template.getAttribute('uv'))
      geometry.setAttribute('bladeOffset', offset)
      geometry.setAttribute('bladeParams', params)
      geometry.setAttribute('bladeClump', clumps)
      geometry.instanceCount = count
      geometry.boundingBox = box.clone()
      geometry.boundingSphere = box.getBoundingSphere(new Sphere())
      return geometry
    }
    chunk.near = instanced(templates!.near, blades.count)
    chunk.far = instanced(templates!.far, Math.max(1, Math.ceil(blades.count * FAR_SHARE)))
    chunk.mesh = this.addMesh(chunk.near, this.nearMaterial)

    // The heads: the blades carrying them, copied out, drawn with the head of their shape. The far chunks draw the
    // first of their blades: only the heads on those
    const farCount = chunk.far.instanceCount
    for (const [list, template, material] of [
      [blades.spikes, templates!.spike, this.spikeMaterial],
      [blades.flowers, templates!.flower, this.flowerMaterial],
    ] as const) {
      if (!list.length)
        continue
      const pick = (from: Float32Array, size: number) => {
        const out = new Float32Array(list.length * size)
        list.forEach((blade, i) => out.set(from.subarray(blade * size, blade * size + size), i * size))
        return new InstancedBufferAttribute(out, size)
      }
      const geometry = new InstancedBufferGeometry()
      geometry.index = template.index
      geometry.setAttribute('position', template.getAttribute('position'))
      geometry.setAttribute('uv', template.getAttribute('uv'))
      geometry.setAttribute('bladeOffset', pick(blades.offsets, 3))
      geometry.setAttribute('bladeParams', pick(blades.params, 4))
      geometry.setAttribute('bladeClump', pick(blades.clumps, 4))
      geometry.instanceCount = list.length
      geometry.boundingBox = box.clone()
      geometry.boundingSphere = box.getBoundingSphere(new Sphere())
      const pastFar = list.findIndex(blade => blade >= farCount)
      chunk.heads.push({
        mesh: this.addMesh(geometry, material),
        geometry,
        near: list.length,
        far: pastFar === -1
          ? list.length
          : pastFar,
      })
    }
  }

  /** A mesh of the grass in its group, cast and lit as its props say */
  private addMesh(geometry: InstancedBufferGeometry, material: MeshStandardNodeMaterial): Mesh {
    const mesh = new Mesh(geometry, material)
    mesh.castShadow = this.props.castShadow
    mesh.receiveShadow = this.props.receiveShadow
    // Not picked by the editor's clicks or brushes: it's selected by its helper
    mesh.raycast = () => {}
    mesh.userData.isEditorInternal = true
    this.group.add(mesh)
    return mesh
  }

  private setLod(chunk: Chunk, far: boolean) {
    const mesh = chunk.mesh!
    const geometry = far
      ? chunk.far!
      : chunk.near!
    if (mesh.geometry !== geometry) {
      mesh.geometry = geometry
      mesh.material = far
        ? this.farMaterial
        : this.nearMaterial
      for (const head of chunk.heads) {
        head.geometry.instanceCount = far
          ? head.far
          : head.near
        head.mesh.visible = head.geometry.instanceCount > 0
      }
    }
  }

  private disposeChunk(chunk: Chunk) {
    if (chunk.mesh) {
      chunk.mesh.removeFromParent()
      chunk.mesh = undefined
    }
    for (const head of chunk.heads) {
      head.mesh.removeFromParent()
      head.geometry.dispose()
    }
    chunk.heads = []
    // The templates' attributes are shared: only the instanced geometries go
    chunk.near?.dispose()
    chunk.far?.dispose()
    chunk.near = undefined
    chunk.far = undefined
    chunk.blades = undefined
  }

  private dropChunks() {
    for (const chunk of this.chunks.values())
      this.disposeChunk(chunk)
    this.chunks.clear()
  }

  private properties(): PropertyField[] {
    const p = this.props
    const slider = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void): PropertyField => ({
      type: 'slider',
      label,
      min,
      max,
      step,
      getValue: get,
      setValue: set,
    })
    const look = (apply: () => void) => {
      apply()
      this.applyLook()
    }
    const blades = (apply: () => void) => {
      apply()
      this.markAllDirty()
    }
    /** The type picked */
    const type = () => p.types[this.brushType] ?? p.types[0]!
    return [
      slider('size (m)', 2, 1024, 1, () => p.size, v => this.resize(v, p.cellSize)),
      slider('cell size (m)', 0.1, 4, 0.05, () => p.cellSize, v => this.resize(p.size, v)),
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
      slider('blades per m²', 1, 400, 1, () => p.bladesPerSquareMeter, v => blades(() => p.bladesPerSquareMeter = v)),
      // The types: the one picked is the one its fields show and the brush paints
      {
        type: 'select',
        label: 'grass type',
        options: () => p.types.map((type, i) => ({
          value: String(i),
          label: `${i + 1}. ${type.name}`,
        })),
        getValue: () => String(this.brushType),
        setValue: v => this.brushType = Math.min(p.types.length - 1, Math.max(0, Number(v) || 0)),
      },
      // Shown so the panel draws the fields again when another type is picked
      {
        type: 'info',
        label: 'brush paints',
        getValue: () => `${this.brushType + 1}. ${type().name}`,
      },
      {
        type: 'buttons',
        label: 'types',
        buttons: [
          {
            label: 'Copy',
            onClick: () => {
              if (p.types.length >= MAX_GRASS_TYPES)
                return
              this.setTypes([
                ...p.types,
                {
                  ...structuredClone(type()),
                  name: `${type().name} ${p.types.length + 1}`,
                },
              ])
              this.brushType = p.types.length - 1
            },
          },
          {
            label: 'Remove',
            onClick: () => {
              if (p.types.length <= 1)
                return
              // Its cells grow the first type, those of the types after it keep theirs
              const removed = this.brushType
              const data = this.typeMap.data
              for (let i = 0; i < data.length; i++) {
                if (data[i] === removed)
                  data[i] = 0
                else if (data[i]! > removed)
                  data[i]!--
              }
              this.setTypes(p.types.filter((_, i) => i !== removed))
              this.typesChanged()
            },
          },
        ],
      },
      {
        type: 'checkbox',
        label: 'brush paints only the type',
        getValue: () => this.brushTypeOnly,
        setValue: v => this.brushTypeOnly = v,
      },
      {
        type: 'select',
        label: 'type map',
        options: () => [
          { value: '', label: 'Paint with the Vegetation brush…' },
          { value: 'fill', label: 'Fill all with this type' },
        ],
        getValue: () => '',
        setValue: v => v === 'fill' && this.fillType(this.brushType),
      },
      slider('density share', 0, 1, 0.01, () => type().density, v => blades(() => type().density = v)),
      slider('shortest (m)', 0.05, 3, 0.01, () => type().height[0], v => blades(() => type().height = [
        v,
        Math.max(v, type().height[1]),
      ])),
      slider('tallest (m)', 0.05, 3, 0.01, () => type().height[1], v => blades(() => type().height = [
        Math.min(v, type().height[0]),
        v,
      ])),
      slider('blade width (m)', 0.005, 0.3, 0.005, () => type().width, v => blades(() => type().width = v)),
      slider('lean', 0, 1, 0.01, () => type().lean, v => blades(() => type().lean = v)),
      slider('clump size (m)', 0.1, 10, 0.05, () => type().clumpSize, v => blades(() => type().clumpSize = v)),
      slider('clumping', 0, 1, 0.01, () => type().clumping, v => blades(() => type().clumping = v)),
      {
        type: 'color',
        label: 'base colour',
        getValue: () => type().baseColor,
        setValue: v => look(() => type().baseColor = v),
      },
      {
        type: 'color',
        label: 'tip colour',
        getValue: () => type().tipColor,
        setValue: v => look(() => type().tipColor = v),
      },
      slider('colour variation', 0, 1, 0.01, () => type().colorVariation, v => look(() => type().colorVariation = v)),
      slider('sway', 0, 1, 0.01, () => type().sway, v => look(() => type().sway = v)),
      slider('wind response', 0, 3, 0.05, () => type().windResponse, v => look(() => type().windResponse = v)),
      slider('roughness', 0.05, 1, 0.01, () => type().roughness, v => look(() => type().roughness = v)),
      slider('translucency', 0, 1, 0.01, () => type().translucency, v => look(() => type().translucency = v)),
      // Its heads: seed heads, ears or flowers on some of its blades
      slider('seed heads', 0, 1, 0.01, () => type().seedHeads, v => blades(() => type().seedHeads = v)),
      {
        type: 'select',
        label: 'head shape',
        options: () => [
          { value: 'spike', label: 'Spike (seed head, ear, plume)' },
          { value: 'flower', label: 'Flower' },
        ],
        getValue: () => type().headShape,
        setValue: v => blades(() => type().headShape = v === 'flower'
          ? 'flower'
          : 'spike'),
      },
      slider('head length', 0.02, 0.8, 0.01, () => type().headLength, v => look(() => type().headLength = v)),
      slider('head width (m)', 0.002, 0.3, 0.001, () => type().headWidth, v => look(() => type().headWidth = v)),
      slider('head droop', 0, 1, 0.01, () => type().headDroop, v => blades(() => type().headDroop = v)),
      {
        type: 'color',
        label: 'head colour',
        getValue: () => type().headColor,
        setValue: v => look(() => type().headColor = v),
      },
      {
        type: 'color',
        label: 'flower middle',
        getValue: () => type().headCenterColor,
        setValue: v => look(() => type().headCenterColor = v),
      },
      slider('detail distance (m)', 5, 200, 1, () => p.lodDistance, v => look(() => p.lodDistance = v)),
      slider('max distance (m)', 10, 400, 1, () => p.maxDistance, v => look(() => p.maxDistance = v)),
      {
        type: 'checkbox',
        label: 'cast shadow',
        getValue: () => p.castShadow,
        setValue: v => look(() => p.castShadow = v),
      },
      {
        type: 'checkbox',
        label: 'receive shadow',
        getValue: () => p.receiveShadow,
        setValue: v => look(() => p.receiveShadow = v),
      },
      slider('seed', 1, 1000, 1, () => p.seed, v => blades(() => p.seed = v)),
    ]
  }

  update(_delta: number): void {}

  override destroy(): void {
    Game.instance().off('beforeRender', this.onFrame)
    this.releaseWind()
    this.dropChunks()
    this.group.removeFromParent()
    this.nearMaterial.dispose()
    this.farMaterial.dispose()
    this.spikeMaterial.dispose()
    this.flowerMaterial.dispose()
    super.destroy()
  }
}

export { GRASS_DEFAULTS }
