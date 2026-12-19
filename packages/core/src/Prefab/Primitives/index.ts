import type { BufferGeometry, Material, Quaternion, Vector3 } from 'three'
import type { PropertyField } from '../../Editor/EditorHelper'
import type { ParameterOverrides } from '../../Graph/Material/MaterialGraphs'
import type { GraphParameter, GraphValue } from '../../Graph/types'
import type { GeometryParams, PrimitiveDefinition, PrimitiveName, PrimitiveOptions, PrimitivePivot } from './definitions'
import {
  Color,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
} from 'three'
import { WithEditorHelper } from '../../Editor/WithEditorHelper'
import Game from '../../Game'
import { materialGraphs } from '../../Graph/Material/MaterialGraphs'
import GameObject from '../../World/GameObject'
import { PrimitiveCollider } from './collider'
import { buildPrimitiveGeometry, PRIMITIVE_DEFINITIONS, primitiveCollides, resolveParams } from './definitions'

export * from './collider'
export * from './definitions'

export abstract class Primitive extends WithEditorHelper(GameObject) {
  public instance: Mesh | LineSegments
  readonly definition: PrimitiveDefinition
  private _params: GeometryParams
  private _pivot: PrimitivePivot
  private _collision: boolean
  /** Set while the primitive collides and the game has a physics world */
  collider?: PrimitiveCollider
  /** Its own material, drawn while it has no material graph */
  readonly baseMaterial: Material
  private _materialGraph?: string
  private _materialParameters: ParameterOverrides = {}
  /** What the collider was last built from, to notice when it needs moving or reshaping */
  private colliderState?: { geometry: BufferGeometry, position: Vector3, quaternion: Quaternion, scale: Vector3 }

  constructor(position: Vector3, definition: PrimitiveDefinition, params?: Partial<GeometryParams>, options: PrimitiveOptions = {}) {
    super(undefined, position)
    this.definition = definition
    this._params = resolveParams(definition, params)
    this._pivot = options.pivot ?? 'center'
    this._collision = primitiveCollides(definition, options.collision)
    const geometry = this.buildGeometry()
    this.instance = definition.lines
      ? new LineSegments(geometry, new LineBasicMaterial({ color: 0x4A9EFF }))
      : new Mesh(geometry, new MeshStandardMaterial({ color: 0x888888 }))
    this.baseMaterial = this.instance.material as Material
    this.instance.position.copy(position)
    Game.instance().scene.add(this.instance)
    this.registerEditorHelper(position, definition.label, {
      onMove: (delta: Vector3) => this.instance.position.add(delta),
      properties: () => [
        ...this.materialGraphProperty(),
        ...this.materialParameterProperties(),
        ...this.materialProperties(),
        this.pivotProperty(),
        ...this.collisionProperty(),
        ...this.geometryProperties(),
      ],
    })
    this.tagWithHelper(this.instance)
  }

  /** A copy of the current geometry params */
  get params(): GeometryParams {
    return { ...this._params }
  }

  /** Changes some geometry params and rebuilds the geometry. Unknown keys are ignored, values are clamped. */
  setParams(changes: Partial<GeometryParams>): void {
    const next = resolveParams(this.definition, {
      ...this._params,
      ...changes,
    })
    if (this.definition.params.every(p => next[p.key] === this._params[p.key]))
      return
    this._params = next
    this.rebuild()
  }

  get pivot(): PrimitivePivot {
    return this._pivot
  }

  /** Moves the origin. The origin stays where it is in the world, so the shape shifts around it. */
  setPivot(pivot: PrimitivePivot): void {
    if (pivot === this._pivot)
      return
    this._pivot = pivot
    this.rebuild()
  }

  get collision(): boolean {
    return this._collision
  }

  setCollision(collision: boolean): void {
    this._collision = primitiveCollides(this.definition, collision)
    this.syncCollider()
  }

  /**
   * Keeps the collider matching the mesh: creates or removes it, moves it with the mesh and
   * reshapes it when the geometry or scale changes. Runs every update, so editor changes apply on the next tick.
   */
  syncCollider(): void {
    const world = Game.instance().physicsWorld
    if (!this._collision || !world) {
      this.removeCollider()
      return
    }

    const { geometry, position, quaternion, scale } = this.instance
    const placement = { position, quaternion, scale }
    const last = this.colliderState
    if (!this.collider) {
      this.collider = new PrimitiveCollider(world, geometry, placement)
    }
    else if (last && (last.geometry !== geometry || !last.scale.equals(scale))) {
      this.collider.reshape(geometry, placement)
    }
    else if (last && (!last.position.equals(position) || !last.quaternion.equals(quaternion))) {
      this.collider.place(placement)
    }
    else {
      return
    }

    this.colliderState = {
      geometry,
      position: position.clone(),
      quaternion: quaternion.clone(),
      scale: scale.clone(),
    }
  }

  private removeCollider(): void {
    this.collider?.destroy()
    this.collider = undefined
    this.colliderState = undefined
  }

  private collisionProperty(): PropertyField[] {
    if (this.definition.lines)
      return []
    return [
      {
        type: 'checkbox',
        label: 'collision',
        getValue: () => this._collision,
        setValue: (v: boolean) => this.setCollision(v),
      },
    ]
  }

  private buildGeometry(): BufferGeometry {
    return buildPrimitiveGeometry(this.definition, this._params, this._pivot)
  }

  private rebuild(): void {
    this.instance.geometry.dispose()
    this.instance.geometry = this.buildGeometry()
  }

  private pivotProperty(): PropertyField {
    return {
      type: 'checkbox',
      label: 'pivot at base',
      getValue: () => this._pivot === 'base',
      setValue: (v: boolean) => this.setPivot(v
        ? 'base'
        : 'center'),
    }
  }

  setParam(key: string, value: number): void {
    this.setParams({ [key]: value })
  }

  /** The material graph it is drawn with, see `setMaterialGraph()` */
  get materialGraph(): string | undefined {
    return this._materialGraph
  }

  /** The values it gives its material graph's parameters, instead of the graph's defaults */
  get materialParameters(): ParameterOverrides {
    return { ...this._materialParameters }
  }

  /**
   * Draw it with a material graph from `graphs/<name>.graph.json`, or with its own material again without a name.
   * `parameters` are values for some of the graph's parameters (e.g. `{ tiling: 4 }`); picking another graph without
   * them starts from that graph's defaults. Its own material's settings (color, roughness...) are kept for when the
   * graph is taken off
   */
  setMaterialGraph(name?: string, parameters?: ParameterOverrides): void {
    const mesh = this.instance
    if (!(mesh instanceof Mesh))
      return
    if ((name || undefined) === this._materialGraph) {
      if (parameters)
        this.setMaterialParameters(parameters)
      return
    }

    this._materialGraph = name || undefined
    this._materialParameters = { ...parameters }
    if (!name) {
      materialGraphs.release(mesh)
      mesh.material = this.baseMaterial
      return
    }

    materialGraphs.apply(mesh, name, this._materialParameters).catch((err: Error) => {
      Game.instance().logger?.warn(`${this.definition.label}: could not use material graph "${name}": ${err.message}`)
      if (this._materialGraph === name)
        mesh.material = this.baseMaterial
    })
  }

  /** Replace the values it gives its material graph's parameters */
  setMaterialParameters(parameters: ParameterOverrides): void {
    this._materialParameters = { ...parameters }
    if (this.instance instanceof Mesh && this._materialGraph)
      materialGraphs.setParameters(this.instance, this._materialParameters)
  }

  /** Give one of its material graph's parameters a value. The graph's default (or `undefined`) removes it */
  setMaterialParameter(name: string, value: GraphValue | undefined): void {
    const next = { ...this._materialParameters }
    const parameter = this.graphParameters().find(p => p.name === name)
    if (value === undefined || (parameter && JSON.stringify(value) === JSON.stringify(parameter.default)))
      delete next[name]
    else
      next[name] = value
    this.setMaterialParameters(next)
  }

  /** Its material graph's parameters, once the graph is loaded */
  private graphParameters(): GraphParameter[] {
    return this._materialGraph
      ? materialGraphs.loaded(this._materialGraph)?.parameters ?? []
      : []
  }

  private materialParameterValue(parameter: GraphParameter): GraphValue {
    return this._materialParameters[parameter.name] ?? parameter.default
  }

  /** A field per parameter of its material graph: a vector gets one per component, a color a color picker */
  private materialParameterProperties(): PropertyField[] {
    return this.graphParameters().flatMap((parameter): PropertyField[] => {
      const label = parameter.name
      const get = () => this.materialParameterValue(parameter)
      switch (parameter.type) {
        case 'float':
        case 'int': {
          const step = parameter.type === 'int'
            ? 1
            : 0.01
          const field = {
            label,
            step,
            getValue: () => Number(get()) || 0,
            setValue: (v: number) => this.setMaterialParameter(parameter.name, v),
          }
          return parameter.min !== undefined && parameter.max !== undefined
            ? [
                {
                  type: 'slider',
                  min: parameter.min,
                  max: parameter.max,
                  ...field,
                },
              ]
            : [
                {
                  type: 'number',
                  min: parameter.min,
                  max: parameter.max,
                  ...field,
                },
              ]
        }
        case 'bool':
          return [
            {
              type: 'checkbox',
              label,
              getValue: () => !!get(),
              setValue: (v: boolean) => this.setMaterialParameter(parameter.name, v),
            },
          ]
        case 'color':
          return [
            {
              type: 'color',
              label,
              getValue: () => colorHex(get()),
              setValue: (v: string) => this.setMaterialParameter(parameter.name, v),
            },
          ]
        case 'vec2':
        case 'vec3':
        case 'vec4': {
          const size = Number(parameter.type.slice(3))
          const components = () => {
            const v = get()
            return Array.from({ length: size }, (_, i) => Array.isArray(v)
              ? Number(v[i]) || 0
              : Number(v) || 0)
          }
          return ['x', 'y', 'z', 'w'].slice(0, size).map((axis, i): PropertyField => ({
            type: 'number',
            label: `${label} ${axis}`,
            step: 0.01,
            getValue: () => components()[i],
            setValue: (v: number) => {
              const next = components()
              next[i] = v
              this.setMaterialParameter(parameter.name, next)
            },
          }))
        }
        // No field to set them with
        case 'texture':
        case 'string':
        case 'entity':
        case 'exec':
          return []
        default:
          // A type a broken file names. A new pin type has to be handled above
          parameter.type satisfies never
          return []
      }
    })
  }

  private materialGraphProperty(): PropertyField[] {
    if (this.definition.lines)
      return []
    return [
      {
        type: 'select',
        label: 'material graph',
        options: () => [
          { value: '', label: 'None' },
          ...materialGraphs.list
            .filter(graph => graph.kind === 'material' && !graph.function)
            .map(graph => ({ value: graph.name, label: graph.name })),
        ],
        getValue: () => this._materialGraph ?? '',
        setValue: (v: string) => this.setMaterialGraph(v || undefined),
        refresh: () => materialGraphs.refreshList(),
      },
    ]
  }

  private materialProperties(): PropertyField[] {
    // Its own material, also while a graph's is drawn
    const mat = this.baseMaterial
    if (!(mat instanceof MeshStandardMaterial))
      return []
    return [
      {
        type: 'color',
        label: 'color',
        getValue: () => `#${mat.color.getHexString()}`,
        setValue: (v: string) => mat.color.set(v),
      },
      {
        type: 'checkbox',
        label: 'wireframe',
        getValue: () => mat.wireframe,
        setValue: (v: boolean) => {
          mat.wireframe = v
          mat.needsUpdate = true
        },
      },
      {
        type: 'slider',
        label: 'roughness',
        min: 0,
        max: 1,
        step: 0.01,
        getValue: () => mat.roughness,
        setValue: (v: number) => { mat.roughness = v },
      },
      {
        type: 'slider',
        label: 'metalness',
        min: 0,
        max: 1,
        step: 0.01,
        getValue: () => mat.metalness,
        setValue: (v: number) => { mat.metalness = v },
      },
    ]
  }

  private geometryProperties(): PropertyField[] {
    return this.definition.params.map(param => ({
      type: 'slider',
      label: param.key,
      min: param.min,
      max: param.max,
      step: param.step,
      getValue: () => this._params[param.key],
      setValue: (v: number) => this.setParam(param.key, v),
    }))
  }

  setReceiveShadow(value: boolean): void {
    this.instance.receiveShadow = value
  }

  setCastShadow(value: boolean): void {
    this.instance.castShadow = value
  }

  update(_delta: number): void {
    this.syncCollider()
  }

  override destroy(): void {
    this.instance.geometry.dispose()
    // A material graph's material is shared, only its own is disposed
    if (this.instance instanceof Mesh)
      materialGraphs.release(this.instance)
    this.baseMaterial.dispose()
    this.removeCollider()
    Game.instance().scene.remove(this.instance)
    super.destroy()
  }
}

/** A color parameter's value as `#rrggbb` */
function colorHex(value: GraphValue): string {
  if (typeof value === 'string')
    return `#${new Color(value).getHexString()}`
  const v = Array.isArray(value)
    ? value
    : [0, 0, 0]
  return `#${new Color(Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0).getHexString()}`
}

export type PrimitiveConstructor = new (position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) => Primitive

export class BoxPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Box, params, options)
  }
}

export class CapsulePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Capsule, params, options)
  }
}

export class CirclePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Circle, params, options)
  }
}

export class ConePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Cone, params, options)
  }
}

export class CylinderPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Cylinder, params, options)
  }
}

export class DodecahedronPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Dodecahedron, params, options)
  }
}

export class EdgesPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Edges, params, options)
  }
}

export class ExtrudePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Extrude, params, options)
  }
}

export class IcosahedronPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Icosahedron, params, options)
  }
}

export class LathePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Lathe, params, options)
  }
}

export class OctahedronPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Octahedron, params, options)
  }
}

export class PlanePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Plane, params, options)
  }

  get width(): number {
    return this.params.width
  }

  get height(): number {
    return this.params.height
  }
}

export class PolyhedronPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Polyhedron, params, options)
  }
}

export class RingPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Ring, params, options)
  }
}

export class ShapePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Shape, params, options)
  }
}

export class SpherePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Sphere, params, options)
  }
}

export class StairsPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Stairs, params, options)
  }
}

export class TetrahedronPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Tetrahedron, params, options)
  }
}

export class TorusPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Torus, params, options)
  }
}

export class TorusKnotPrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.TorusKnot, params, options)
  }
}

export class TubePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Tube, params, options)
  }
}

export class WireframePrimitive extends Primitive {
  constructor(position: Vector3, params?: Partial<GeometryParams>, options?: PrimitiveOptions) {
    super(position, PRIMITIVE_DEFINITIONS.Wireframe, params, options)
  }
}

export const PRIMITIVE_REGISTRY: Record<string, PrimitiveConstructor> & Record<PrimitiveName, PrimitiveConstructor> = {
  Box: BoxPrimitive,
  Capsule: CapsulePrimitive,
  Circle: CirclePrimitive,
  Cone: ConePrimitive,
  Cylinder: CylinderPrimitive,
  Dodecahedron: DodecahedronPrimitive,
  Edges: EdgesPrimitive,
  Extrude: ExtrudePrimitive,
  Icosahedron: IcosahedronPrimitive,
  Lathe: LathePrimitive,
  Octahedron: OctahedronPrimitive,
  Plane: PlanePrimitive,
  Polyhedron: PolyhedronPrimitive,
  Ring: RingPrimitive,
  Shape: ShapePrimitive,
  Sphere: SpherePrimitive,
  Stairs: StairsPrimitive,
  Tetrahedron: TetrahedronPrimitive,
  Torus: TorusPrimitive,
  TorusKnot: TorusKnotPrimitive,
  Tube: TubePrimitive,
  Wireframe: WireframePrimitive,
}
