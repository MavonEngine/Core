import type { Group, Light, LightShadow } from 'three'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { EditorHelperAttachment, PropertyField } from '../Editor/EditorHelper'
import type { LogicGraphProps, LogicGraphSide } from '../Graph/Logic/logicGraphObject'
import type { GraphValue } from '../Graph/types'
import type { ParticleEffectProps } from '../Particles/ParticleEffectObject'
import type { LightPrimitive } from '../Prefab/Lights/index'
import type { Primitive } from '../Prefab/Primitives/index'
import type GameScene from './GameScene'
import type { SceneObjectData } from './types'
import { Mesh, MeshStandardMaterial, OrthographicCamera, Vector3 } from 'three'
import { clone } from 'three/examples/jsm/utils/SkeletonUtils.js'
import { AutoLodMesh } from '../AutoLod/AutoLodMesh'
import { autoLodUnsupported, loadAutoLod, modelMeshes } from '../AutoLod/autoLodModel'
import { loadModelLodSettings, modelLodSettings, onModelLodSettings, setModelLodSettings } from '../AutoLod/modelLodSettings'
import { WithEditorHelper } from '../Editor/WithEditorHelper'
import Game from '../Game'
import { LOGIC_GRAPH_TYPE, LogicGraphObject, runsOn } from '../Graph/Logic/logicGraphObject'
import { materialGraphs } from '../Graph/Material/MaterialGraphs'
import { PARTICLE_EFFECT_TYPE, ParticleEffectObject } from '../Particles/ParticleEffectObject'
import { registerParticleNodes } from '../Particles/particleNodes'
import { particleChoices, particleLabel } from '../Particles/System/ParticlePreviewRegistry'
import { LIGHT_REGISTRY } from '../Prefab/Lights/index'
import { getPrefab, spawnPrefab } from '../Prefab/PrefabRegistry'
import { PRIMITIVE_REGISTRY } from '../Prefab/Primitives/index'
import { registerWorldPrefabs } from '../Prefab/registerWorldPrefabs'
import { registerSkyPrefabs } from '../Prefab/Sky/registerSkyPrefabs'
import { SCATTER_TYPE } from '../Scatter/scatterData'
import ScatterLayer from '../Scatter/ScatterLayer'
import Terrain from '../Terrain/Terrain'
import { TERRAIN_TYPE } from '../Terrain/terrainData'
import GameObject from '../World/GameObject'
import { primitiveOptionsFromProps, primitiveType } from './primitiveSceneObjects'
import { registerSceneObject, registerSceneObjectResolver } from './SceneObjectRegistry'
// The effects that come with the engine register themselves
import '../Particles/Effects/Debris'
import '../Particles/Effects/DustPuff'
import '../Particles/Effects/Explosion'
import '../Particles/Effects/Fire'
import '../Particles/Effects/Rain'
import '../Particles/Effects/Smoke'
import '../Particles/Effects/Snow'
import '../Particles/Effects/Sparks'

/**
 * The client side of the scene object types that come with the engine. None of them exist on the server,
 * they are visuals only; a project registers `server` factories for what the server needs.
 *
 * - `Primitive:<Box|Sphere|…>` props: color, roughness, metalness, wireframe, castShadow, receiveShadow, materialGraph,
 *   materialParameters (values for some of the graph's parameters, e.g. `{ tiling: 4 }`), plus the primitive's
 *   geometry params (see PRIMITIVE_DEFINITIONS, e.g. width/height/depth for Box, radius for Sphere) pivot ('center' | 'base') and collision.
 *   Missing params use their defaults, a missing pivot is 'center', collision is on unless false.
 *   The server builds their colliders, see primitiveSceneObjects
 * - `Light:<AmbientLight|DirectionalLight|…>` props: color, intensity, castShadow, shadowMapSize (+ shadowArea, shadowFar for directional lights)
 * - `Model` props: resource (name of a loaded gltfModel), castShadow, receiveShadow, autoLod, lodErrorPixels, lodDistance
 * - `prefab:<key>` any prefab of the prefab registry, by its key. The sky's (`prefab:Sun`, `prefab:Sky`, `prefab:Atmosphere`,
 *   `prefab:Wind`, `prefab:Clouds`) save their settings as props, see Prefab/Sky/skySystem
 * - `ParticleEffect` props: effect (a registered particle effect's name, e.g. `Smoke`), playing (false waits for a
 *   graph or code to play it), wind (false: a Wind in the scene doesn't move it), collider (true: its bouncing
 *   particles hit the scene's colliders, otherwise its own flat ground), aroundCamera (true: new particles start
 *   around the camera, for weather). See Particles/ParticleEffectObject; logic
 *   graphs drive it with the Particles nodes
 * - `LogicGraph` props: graph, side ('client' | 'server' | 'both'), target, parameters. Runs a logic graph, see
 *   Graph/Logic/logicGraphObject (which the server registers too)
 * - `Terrain` props: see TerrainProps. A heightmap with painted material layers; the server builds its heightfield
 *   collider, see Terrain/terrainSceneObjects
 * - `ScatterLayer` props: see ScatterLayerProps. Assets painted with a scatter brush; the server builds their colliders
 */

export { primitiveType } from './primitiveSceneObjects'

export function lightType(name: string) {
  return `Light:${name}`
}

export const MODEL_TYPE = 'Model'

export function prefabType(key: string) {
  return `prefab:${key}`
}

type Props = Record<string, unknown>

function str(v: unknown) {
  return typeof v === 'string'
    ? v
    : undefined
}
function num(v: unknown) {
  return typeof v === 'number' && Number.isFinite(v)
    ? v
    : undefined
}
function bool(v: unknown) {
  return typeof v === 'boolean'
    ? v
    : undefined
}

/** Values for a graph's parameters, by name: what of `v` looks like them */
function graphValues(v: unknown): Record<string, GraphValue> {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    return {}
  return Object.fromEntries(Object.entries(v).filter(([, value]) => ['number', 'boolean', 'string'].includes(typeof value)
    || (Array.isArray(value) && value.every(n => typeof n === 'number'))))
}

function primitiveProps(primitive: Primitive): Props {
  const props: Props = { ...primitive.params, pivot: primitive.pivot, collision: primitive.collision }
  const mesh = primitive.instance
  if (mesh instanceof Mesh) {
    props.castShadow = mesh.castShadow
    props.receiveShadow = mesh.receiveShadow
    const material = primitive.baseMaterial
    if (material instanceof MeshStandardMaterial) {
      props.color = `#${material.color.getHexString()}`
      props.roughness = material.roughness
      props.metalness = material.metalness
      if (material.wireframe)
        props.wireframe = true
    }
    if (primitive.materialGraph) {
      props.materialGraph = primitive.materialGraph
      const parameters = primitive.materialParameters
      if (Object.keys(parameters).length)
        props.materialParameters = parameters
    }
  }
  return props
}

function applyPrimitiveProps(primitive: Primitive, props: Props = {}) {
  const mesh = primitive.instance
  if (!(mesh instanceof Mesh))
    return
  mesh.castShadow = bool(props.castShadow) ?? mesh.castShadow
  mesh.receiveShadow = bool(props.receiveShadow) ?? mesh.receiveShadow
  const material = primitive.baseMaterial
  if (material instanceof MeshStandardMaterial) {
    const color = str(props.color)
    if (color)
      material.color.set(color)
    material.roughness = num(props.roughness) ?? material.roughness
    material.metalness = num(props.metalness) ?? material.metalness
    material.wireframe = bool(props.wireframe) ?? false
  }
  primitive.setMaterialGraph(str(props.materialGraph), graphValues(props.materialParameters))
}

/** Only some lights have a shadow */
function shadowOf(light: Light): LightShadow | undefined {
  return (light as Light & { shadow?: LightShadow }).shadow
}

function lightProps(light: LightPrimitive): Props {
  const instance: Light = light.instance
  const props: Props = {
    color: `#${instance.color.getHexString()}`,
    intensity: instance.intensity,
    castShadow: instance.castShadow,
  }

  const shadow = shadowOf(instance)
  if (instance.castShadow && shadow) {
    props.shadowMapSize = shadow.mapSize.x
    if (shadow.camera instanceof OrthographicCamera) {
      props.shadowArea = shadow.camera.right
      props.shadowFar = shadow.camera.far
    }
  }
  return props
}

function applyLightProps(light: LightPrimitive, props: Props = {}) {
  const color = str(props.color)
  if (color)
    light.instance.color.set(color)
  light.instance.intensity = num(props.intensity) ?? light.instance.intensity
  light.instance.castShadow = bool(props.castShadow) ?? light.instance.castShadow

  const shadow = shadowOf(light.instance)
  if (!shadow)
    return

  const mapSize = num(props.shadowMapSize)
  if (mapSize)
    shadow.mapSize.set(mapSize, mapSize)

  // Directional lights: the half size of the area that gets shadows, and how far from the light
  const camera = shadow.camera
  if (camera instanceof OrthographicCamera) {
    const area = num(props.shadowArea)
    if (area) {
      camera.left = -area
      camera.right = area
      camera.top = area
      camera.bottom = -area
    }
    camera.far = num(props.shadowFar) ?? camera.far
    camera.updateProjectionMatrix()
  }
}

/** Where a model's Auto LOD is at */
export type AutoLodStatus = 'off' | 'loading' | 'on' | 'failed'

/**
 * A loaded GLTF model placed in the scene. With `autoLod`, its meshes draw only as much detail as the camera can see
 * (see `AutoLodMesh`)
 */
export class ModelObject extends GameObject implements EditorHelperAttachment {
  instance: Group
  readonly resource: string
  private gltf: GLTF
  private lods: AutoLodMesh[] = []
  private _autoLod = false
  private _lodErrorPixels = 1
  private _lodDistance = 1
  private offLodSettings: () => void
  /** Bumped on every Auto LOD change, so a load that finishes after a newer one is dropped */
  private lodRequest = 0
  autoLodStatus: AutoLodStatus = 'off'
  /** Why Auto LOD failed, or how far a build has come */
  autoLodMessage = ''

  constructor(resource: string, gltf: GLTF) {
    super()
    this.resource = resource
    this.gltf = gltf
    this.instance = clone(gltf.scene) as Group
    Game.instance().scene.add(this.instance)
    // The model's Auto LOD settings, changed on any instance of it, apply to all
    this.offLodSettings = onModelLodSettings((changed) => {
      if (changed === resource)
        this.applyLodSettings()
    })
  }

  setShadows(cast: boolean, receive: boolean) {
    this.instance.traverse((o) => {
      if (o instanceof Mesh) {
        o.castShadow = cast
        o.receiveShadow = receive
      }
    })
  }

  get castShadow() {
    let cast = false
    this.instance.traverse(o => (cast ||= o instanceof Mesh && o.castShadow))
    return cast
  }

  get receiveShadow() {
    let receive = false
    this.instance.traverse(o => (receive ||= o instanceof Mesh && o.receiveShadow))
    return receive
  }

  /** Whether the meshes draw only as much detail as the camera can see */
  get autoLod(): boolean {
    return this._autoLod
  }

  set autoLod(value: boolean) {
    if (value === this._autoLod)
      return
    this._autoLod = value
    if (value)
      void this.enableAutoLod()
    else
      this.disableAutoLod()
  }

  /** The most pixels Auto LOD may move the surface on screen: higher draws fewer triangles */
  get lodErrorPixels(): number {
    return this._lodErrorPixels
  }

  set lodErrorPixels(value: number) {
    this._lodErrorPixels = value
    for (const lod of this.lods)
      lod.errorPixels = value
  }

  /** How far away Auto LOD keeps detail: 1 by default, lower drops it sooner (0.5 at half the distance) */
  get lodDistance(): number {
    return this._lodDistance
  }

  set lodDistance(value: number) {
    this._lodDistance = value
    for (const lod of this.lods)
      lod.distanceScale = value
  }

  /** The Auto LOD triangles drawn the last frame, and how many the meshes have */
  get autoLodTriangles(): { drawn: number, total: number } {
    let drawn = 0
    let total = 0
    for (const lod of this.lods) {
      drawn += lod.triangles
      total += lod.sourceTriangles
    }
    return { drawn, total }
  }

  private async enableAutoLod() {
    const request = ++this.lodRequest
    this.autoLodStatus = 'loading'
    this.autoLodMessage = ''
    const source = Game.instance().resources.sources.find(s => s.name === this.resource)
    const path = source && [source.path].flat()[0]
    try {
      const [data] = await Promise.all([
        loadAutoLod(path, this.gltf.scene, (done, total) => {
          if (request === this.lodRequest)
            this.autoLodMessage = `building ${done}/${total} meshes`
        }),
        loadModelLodSettings(this.resource),
      ])
      // Turned off, again, or destroyed meanwhile
      if (request !== this.lodRequest)
        return
      const meshes = modelMeshes(this.instance)
      this.lods = meshes.flatMap((mesh, i) => {
        const dag = data.meshes[i]
        if (!dag || autoLodUnsupported(mesh))
          return []
        const lod = new AutoLodMesh(mesh, dag)
        lod.errorPixels = this._lodErrorPixels
        lod.distanceScale = this._lodDistance
        return [lod]
      })
      this.applyLodSettings()
      this.autoLodStatus = 'on'
      this.autoLodMessage = this.lods.length
        ? ''
        : 'no mesh it can take: skinned, morphing, multi-material and small ones stay as they are'
    }
    catch (err) {
      if (request !== this.lodRequest)
        return
      this.autoLodStatus = 'failed'
      this.autoLodMessage = (err as Error).message
      console.error(`Auto LOD of ${this.resource} failed:`, err)
    }
  }

  /** The model's triangles Auto LOD draws, at full detail */
  private get lodSourceTriangles(): number {
    return this.lods.reduce((sum, lod) => sum + lod.sourceTriangles, 0)
  }

  /** The model's cap on its detail, shared out over its meshes by their size */
  private applyLodSettings() {
    const { maxTriangles } = modelLodSettings(this.resource)
    const total = this.lodSourceTriangles
    for (const lod of this.lods) {
      lod.maxTriangles = maxTriangles > 0 && maxTriangles < total
        ? Math.max(1, Math.round(maxTriangles * lod.sourceTriangles / total))
        : 0
    }
  }

  private disableAutoLod() {
    this.lodRequest++
    for (const lod of this.lods)
      lod.dispose()
    this.lods = []
    this.autoLodStatus = 'off'
    this.autoLodMessage = ''
  }

  /** The Properties panel's Auto LOD fields */
  properties = (): PropertyField[] => [
    {
      type: 'checkbox',
      label: 'Auto LOD',
      getValue: () => this.autoLod,
      setValue: (v) => { this.autoLod = v },
    },
    ...(this.autoLod
      ? [
        {
          type: 'slider',
          label: 'LOD distance',
          min: 0.05,
          max: 2,
          step: 0.05,
          getValue: () => this.lodDistance,
          setValue: (v: number) => { this.lodDistance = v },
        },
        {
          type: 'slider',
          label: 'LOD error (px)',
          min: 0.25,
          max: 8,
          step: 0.25,
          getValue: () => this.lodErrorPixels,
          setValue: (v: number) => { this.lodErrorPixels = v },
        },
        ...(this.lods.length
          ? [
              {
                type: 'slider',
                // The model's own setting: every instance of it follows
                label: 'Max triangles (all of this model)',
                min: 0,
                max: this.lodSourceTriangles,
                step: Math.max(1, Math.round(this.lodSourceTriangles / 200)),
                getValue: () => modelLodSettings(this.resource).maxTriangles || this.lodSourceTriangles,
                setValue: (v: number) => setModelLodSettings(this.resource, {
                  maxTriangles: v >= this.lodSourceTriangles
                    ? 0
                    : Math.max(1, Math.round(v)),
                }),
              } satisfies PropertyField,
            ]
          : []),
        {
          type: 'info',
          label: 'LOD status',
          getValue: () => this.autoLodInfo(),
        },
      ] satisfies PropertyField[]
      : []),
  ]

  private autoLodInfo(): string {
    if (this.autoLodStatus !== 'on')
      return [this.autoLodStatus, this.autoLodMessage].filter(Boolean).join(': ')
    if (this.autoLodMessage)
      return this.autoLodMessage
    const { drawn, total } = this.autoLodTriangles
    return `${drawn.toLocaleString()} of ${total.toLocaleString()} triangles`
  }

  update(_delta: number): void {}

  override destroy(): void {
    this.disableAutoLod()
    this.offLodSettings()
    Game.instance().scene.remove(this.instance)
    super.destroy()
  }
}

const SIDES: LogicGraphSide[] = ['client', 'server', 'both']

/**
 * A logic graph on the client, with an editor helper to select, move and set it up by. It runs here only when its
 * side includes the client, but is always built so the editor shows it
 */
class ClientLogicGraph extends WithEditorHelper(LogicGraphObject) {
  constructor(data: SceneObjectData, scene: GameScene | undefined) {
    const props = data.props as LogicGraphProps | undefined
    // Not running on this side: no graph to load
    super(runsOn(props?.side, 'client')
      ? data
      : {
          ...data,
          props: { ...props, graph: undefined },
        }, scene, 'client')
    this.props.graph = props?.graph

    const setProp = (changes: Partial<LogicGraphProps>) => this.scene?.setProps(this.id, {
      ...this.props,
      ...changes,
    })
    this.registerEditorHelper(this.position.clone(), `Logic: ${props?.graph || 'no graph'}`, {
      onMove: delta => this.position.add(delta),
      properties: [
        {
          type: 'select',
          label: 'graph',
          options: () => [
            { value: '', label: 'None' },
            ...materialGraphs.list.filter(graph => graph.kind === 'logic' && !graph.function).map(graph => ({ value: graph.name, label: graph.name })),
          ],
          getValue: () => this.props.graph ?? '',
          setValue: v => setProp({ graph: v || undefined }),
          refresh: () => materialGraphs.refreshList(),
        },
        {
          type: 'select',
          label: 'runs on',
          options: () => SIDES.map(side => ({ value: side, label: side })),
          getValue: () => this.props.side ?? 'client',
          setValue: v => setProp({ side: v as LogicGraphSide }),
        },
        {
          type: 'select',
          label: 'self',
          options: () => [
            { value: '', label: 'This object' },
            ...(this.scene?.getEntries() ?? [])
              .filter(entry => entry.data.id !== this.id)
              .map(entry => ({ value: entry.data.id, label: entry.data.name ?? entry.data.id })),
          ],
          getValue: () => this.props.target ?? '',
          setValue: v => setProp({ target: v || undefined }),
        },
      ],
    })
  }
}

/**
 * A particle effect in the scene, with an editor helper to select, move, set up and try it by
 */
class ClientParticleEffect extends ParticleEffectObject {
  /** Where the helper was last put: when the group is elsewhere, something else (a graph) moved it */
  private readonly synced = new Vector3()

  constructor(data: SceneObjectData, scene: GameScene | undefined) {
    super(data.id, data.props as ParticleEffectProps | undefined, new Vector3(...data.transform.position))
    this.synced.copy(this.instance.position)

    const setProp = (changes: Partial<ParticleEffectProps>) => scene?.setProps(this.id, {
      ...this.props,
      ...changes,
    })
    this.registerEditorHelper(this.instance.position.clone(), `Particles: ${this.props.effect
      ? particleLabel(this.props.effect)
      : 'none'}`, {
      onMove: () => {
        if (!this.editorHelper)
          return
        this.instance.position.copy(this.editorHelper.mesh.position)
        this.synced.copy(this.instance.position)
      },
      properties: [
        {
          type: 'particlePreview',
          label: 'preview',
          getValue: () => this.props.effect ?? '',
        },
        {
          type: 'select',
          label: 'effect',
          options: () => [
            { value: '', label: 'None' },
            ...particleChoices(),
          ],
          getValue: () => this.props.effect ?? '',
          setValue: v => setProp({ effect: v || undefined }),
        },
        {
          type: 'checkbox',
          label: 'plays on start',
          getValue: () => this.props.playing !== false,
          setValue: v => setProp({
            playing: v
              ? undefined
              : false,
          }),
        },
        {
          type: 'checkbox',
          label: 'wind',
          getValue: () => this.wind,
          setValue: v => setProp({
            wind: v
              ? undefined
              : false,
          }),
        },
        {
          type: 'checkbox',
          label: 'around camera',
          getValue: () => this.aroundCamera,
          setValue: v => setProp({ aroundCamera: v || undefined }),
        },
        {
          type: 'checkbox',
          label: 'collider',
          getValue: () => this.collider,
          setValue: v => setProp({ collider: v || undefined }),
        },
        {
          type: 'buttons',
          label: 'try',
          buttons: [
            {
              label: 'Play',
              onClick: () => this.play(),
            },
            {
              label: 'Stop',
              onClick: () => this.stop(),
            },
            {
              label: 'Burst',
              onClick: () => this.burst(10),
            },
          ],
        },
      ],
    })
  }

  override update(delta: number): void {
    super.update(delta)
    // The helper follows the group when a graph moves it
    if (this.editorHelper && !this.instance.position.equals(this.synced)) {
      this.editorHelper.mesh.position.copy(this.instance.position)
      this.synced.copy(this.instance.position)
    }
  }
}

let registered = false

export function registerBuiltinSceneObjects() {
  if (registered)
    return
  registered = true

  for (const [name, PrimitiveClass] of Object.entries(PRIMITIVE_REGISTRY)) {
    registerSceneObject<Primitive>({
      type: primitiveType(name),
      label: name,
      client(data) {
        const position = new Vector3(...data.transform.position)
        const primitive = new PrimitiveClass(position, data.props as Record<string, number> | undefined, primitiveOptionsFromProps(data.props))
        applyPrimitiveProps(primitive, data.props)
        return primitive
      },
      serialize: primitiveProps,
    })
  }

  for (const [name, LightClass] of Object.entries(LIGHT_REGISTRY)) {
    registerSceneObject<LightPrimitive>({
      type: lightType(name),
      label: name,
      client(data) {
        const light = new LightClass(new Vector3(...data.transform.position))
        applyLightProps(light, data.props)
        return light
      },
      serialize: lightProps,
    })
  }

  registerSceneObject<ModelObject>({
    type: MODEL_TYPE,
    label: 'Model',
    client(data) {
      const resource = str(data.props?.resource)
      const gltf = resource
        ? Game.instance().resources.items[resource]
        : undefined
      if (!resource || !gltf || !('scene' in gltf))
        throw new Error(`Model needs the name of a loaded gltfModel resource in props.resource, got "${resource}"`)

      const model = new ModelObject(resource, gltf as GLTF)
      model.setShadows(bool(data.props?.castShadow) ?? true, bool(data.props?.receiveShadow) ?? true)
      model.lodErrorPixels = num(data.props?.lodErrorPixels) ?? 1
      model.lodDistance = num(data.props?.lodDistance) ?? 1
      model.autoLod = bool(data.props?.autoLod) ?? false
      return model
    },
    serialize: model => ({
      resource: model.resource,
      castShadow: model.castShadow,
      receiveShadow: model.receiveShadow,
      // Left out when off, so scenes without it stay as they were
      ...(model.autoLod
        ? { autoLod: true, lodErrorPixels: model.lodErrorPixels, lodDistance: model.lodDistance }
        : {}),
    }),
  })

  registerSceneObject<ClientLogicGraph>({
    type: LOGIC_GRAPH_TYPE,
    label: 'Logic Graph',
    client: (data, { scene }) => new ClientLogicGraph(data, scene),
    serialize: object => ({ ...object.props }),
  })

  registerSceneObject<ClientParticleEffect>({
    type: PARTICLE_EFFECT_TYPE,
    label: 'Particle Effect',
    client: (data, { scene }) => new ClientParticleEffect(data, scene),
    serialize: object => ({ ...object.props }),
    transformTarget: object => object.instance,
  })
  registerParticleNodes()

  registerSceneObject<Terrain>({
    type: TERRAIN_TYPE,
    label: 'Terrain',
    client: data => new Terrain(data),
    serialize: terrain => terrain.sceneProps(),
  })

  registerSceneObject<ScatterLayer>({
    type: SCATTER_TYPE,
    label: 'Scatter layer',
    client: data => new ScatterLayer(data),
    serialize: layer => layer.sceneProps(),
  })

  registerSkyPrefabs()
  registerWorldPrefabs()

  registerSceneObjectResolver((type) => {
    if (!type.startsWith('prefab:'))
      return undefined

    const key = type.slice('prefab:'.length)
    const prefab = getPrefab(key)
    if (!prefab)
      return undefined

    return {
      type,
      label: prefab.label ?? prefab.name,
      plugin: prefab.plugin,
      client(data) {
        const result = spawnPrefab(key, new Vector3(...data.transform.position))
        if (result?.clearPanes)
          Game.instance().editor?.trigger('prefabPanesCleared')
        if (result?.addBindings)
          Game.instance().editor?.trigger('prefabCreated', { label: prefab.label ?? prefab.name, addBindings: result.addBindings })
        return result?.object
      },
    }
  })
}
