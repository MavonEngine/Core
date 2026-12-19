import type { BufferGeometry } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { SceneObjectData } from '../../Scene/types'
import type { VegetationLayer } from '../vegetation'
import type { WaterSurface } from '../waterSurfaces'
import type { BladeChunk } from './grassBlades'
import type { GrassProps } from './grassData'
import { Box3, Group, InstancedBufferAttribute, InstancedBufferGeometry, MathUtils, Mesh, Sphere, Vector3 } from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { collectPushPoints, PushPoints } from '../../Shaders/Nodes/pushPoints'
import { GroundSampler, groundSignature, terrainsUnder } from '../../Terrain/ground'
import GameObject from '../../World/GameObject'
import { skyState } from '../Sky/skyState'
import { retainWindField } from '../Sky/windFieldNode'
import { worldWaters } from '../waterSurfaces'
import { buildBladeChunk, CHUNK_SIZE, chunksPerSide } from './grassBlades'
import { DensityMap, densityResolution, GRASS_DEFAULTS, grassPropsFrom } from './grassData'
import { bladeGeometry, createGrassMaterial, createGrassUniforms, WAVE_LENGTH } from './grassMaterial'

const MAX_PUSH_POINTS = 32
/** Seconds the grass takes to feel (about two thirds of the way) a Wind coming or going */
const WIND_EASE = 1.5

/** Chunks built per frame at most, so walking into a field doesn't stall a frame */
const BUILDS_PER_FRAME = 4
/** Share of the blades the far chunks draw */
const FAR_SHARE = 0.35
/** Seconds between checks whether a terrain under the grass changed */
const GROUND_CHECK = 0.5

interface Chunk {
  cx: number
  cz: number
  blades?: BladeChunk
  mesh?: Mesh
  near?: InstancedBufferGeometry
  far?: InstancedBufferGeometry
  dirty: boolean
}

/** The blade shapes, shared by every layer: near ones curve, far ones are a single triangle */
let templates: { near: BufferGeometry, far: BufferGeometry } | undefined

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
  readonly group = new Group()
  readonly uniforms = createGrassUniforms()
  readonly pushPoints = new PushPoints(MAX_PUSH_POINTS)
  private nearMaterial: MeshStandardNodeMaterial
  private farMaterial: MeshStandardNodeMaterial
  private chunks = new Map<string, Chunk>()
  private extraPushPoints: { position: Vector3, radius: number }[] = []
  private ground?: GroundSampler
  /** The water in the world, which grass doesn't grow under */
  private waters: WaterSurface[] = []
  private groundKey = ''
  private groundCheck = 0
  private encoded?: string | null
  private onFrame = (delta: number) => this.frame(delta)
  private releaseWind: () => void

  constructor(data: Pick<SceneObjectData, 'transform' | 'props'>) {
    const position = new Vector3(...data.transform.position)
    super(undefined, position)
    this.props = grassPropsFrom(data.props)
    this.map = DensityMap.fromProps(this.props)
    // Dropped in from the asset list with nothing painted: a patch to start from
    if (!data.props)
      this.map.paint(0, 0, this.props.size * 0.4, 1, 0.5, false)

    templates ??= {
      near: bladeGeometry(5),
      far: bladeGeometry(1),
    }
    this.nearMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1)
    this.farMaterial = createGrassMaterial(this.uniforms, this.pushPoints, 1.6)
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
      properties: this.properties(),
    })
  }

  /** The props to save, the density map encoded (only again once it changed) */
  sceneProps(): Record<string, unknown> {
    if (this.encoded === undefined)
      this.encoded = this.map.encode() ?? null
    const props: Record<string, unknown> = {
      ...this.props,
      height: [...this.props.height],
    }
    delete props.density
    if (this.encoded)
      props.density = this.encoded
    return props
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
    this.encoded = undefined
    this.dropChunks()
  }

  private applyLook() {
    const u = this.uniforms
    const p = this.props
    u.baseColor.value.set(p.baseColor)
    u.tipColor.value.set(p.tipColor)
    u.colorVariation.value = p.colorVariation
    u.sway.value = p.sway
    u.windResponse.value = p.windResponse
    u.maxDistance.value = p.maxDistance
    u.translucency.value = p.translucency
    this.nearMaterial.roughness = p.roughness
    this.farMaterial.roughness = p.roughness
    for (const chunk of this.chunks.values()) {
      if (chunk.mesh) {
        chunk.mesh.castShadow = p.castShadow
        chunk.mesh.receiveShadow = p.receiveShadow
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
    let builds = 0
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
          chunk = { cx, cz, dirty: true }
          this.chunks.set(key, chunk)
        }
        if (chunk.dirty && builds < BUILDS_PER_FRAME) {
          this.buildChunk(chunk)
          builds++
        }
        if (chunk.mesh && chunk.blades)
          this.setLod(chunk, distance > p.lodDistance)
      }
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
      : undefined)
    this.disposeChunk(chunk)
    chunk.blades = blades
    if (!blades.count)
      return

    const offset = new InstancedBufferAttribute(blades.offsets, 3)
    const params = new InstancedBufferAttribute(blades.params, 4)
    const clumps = new InstancedBufferAttribute(blades.clumps, 4)
    // Bounds of the roots, raised by the tallest blade and widened by how far it bends
    const reachUp = this.props.height[1]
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
    const mesh = new Mesh(chunk.near, this.nearMaterial)
    mesh.castShadow = this.props.castShadow
    mesh.receiveShadow = this.props.receiveShadow
    // Not picked by the editor's clicks or brushes: it's selected by its helper
    mesh.raycast = () => {}
    mesh.userData.isEditorInternal = true
    chunk.mesh = mesh
    this.group.add(mesh)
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
    }
  }

  private disposeChunk(chunk: Chunk) {
    if (chunk.mesh) {
      chunk.mesh.removeFromParent()
      chunk.mesh = undefined
    }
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
      slider('shortest (m)', 0.05, 3, 0.01, () => p.height[0], v => blades(() => p.height = [
        v,
        Math.max(v, p.height[1]),
      ])),
      slider('tallest (m)', 0.05, 3, 0.01, () => p.height[1], v => blades(() => p.height = [
        Math.min(v, p.height[0]),
        v,
      ])),
      slider('clump size (m)', 0.1, 10, 0.05, () => p.clumpSize, v => blades(() => p.clumpSize = v)),
      slider('clumping', 0, 1, 0.01, () => p.clumping, v => blades(() => p.clumping = v)),
      slider('blade width (m)', 0.01, 0.3, 0.005, () => p.width, v => blades(() => p.width = v)),
      {
        type: 'color',
        label: 'base colour',
        getValue: () => p.baseColor,
        setValue: v => look(() => p.baseColor = v),
      },
      {
        type: 'color',
        label: 'tip colour',
        getValue: () => p.tipColor,
        setValue: v => look(() => p.tipColor = v),
      },
      slider('colour variation', 0, 1, 0.01, () => p.colorVariation, v => look(() => p.colorVariation = v)),
      slider('sway', 0, 1, 0.01, () => p.sway, v => look(() => p.sway = v)),
      slider('wind response', 0, 3, 0.05, () => p.windResponse, v => look(() => p.windResponse = v)),
      slider('roughness', 0.05, 1, 0.01, () => p.roughness, v => look(() => p.roughness = v)),
      slider('translucency', 0, 1, 0.01, () => p.translucency, v => look(() => p.translucency = v)),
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

  destroy(): void {
    Game.instance().off('beforeRender', this.onFrame)
    this.releaseWind()
    this.dropChunks()
    this.group.removeFromParent()
    this.nearMaterial.dispose()
    this.farMaterial.dispose()
    super.destroy()
  }
}

export { GRASS_DEFAULTS }
