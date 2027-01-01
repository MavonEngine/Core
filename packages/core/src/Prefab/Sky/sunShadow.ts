import type { Camera, DirectionalLight, DirectionalLightShadow, InstancedMesh, Mesh, Node, NodeBuilder, Object3D, OrthographicCamera, PerspectiveCamera, Renderer, SkinnedMesh } from 'three/webgpu'
import type { Float, Vec3 } from '../../Shaders/Nodes/types'
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js'
import { positionWorld, vec3, vec4 } from 'three/tsl'
import { ShadowNode, Sphere, Vector3 } from 'three/webgpu'
import { retype } from '../../Shaders/Nodes/types'

/** A factor on the sun's light at a world position (0..1): the Clouds' shade */
export type SunlightFactor = (position: Vec3) => Float

/** The Sun's cascades: how many, where each ends, and how far sunward of its slice of the view a caster still counts */
export interface Cascades {
  /** 2..4 */
  count: number
  /** where the nearest ends (m from the camera); the others spread out from it to `distance` */
  first: number
  /** where the last ends (m from the camera): no shadows beyond */
  distance: number
  /** how far sunward (m) of the slice it shades each cascade's map starts, for tall casters (a mountain, a mast) */
  margin: number
}

/**
 * Where the cascades end (m from the camera), from `first` to `distance` in equal ratios: 30 m to 3 km in four is
 * 30, 139, 646 and 3000. The near one is small and sharp (a person's shadow); each further one a few times larger
 */
export function cascadeEnds(c: Cascades): number[] {
  const n = Math.max(c.count, 1)
  if (n === 1)
    return [c.distance]
  const ratio = Math.max(c.distance / Math.max(c.first, 0.1), 1)
  return Array.from({ length: n }, (_, i) => c.first * ratio ** (i / (n - 1)))
}

/**
 * How often each cascade's map is drawn, in frames, and on which (frame % every === offset). Each cascade draws the
 * scene again. The nearest two hold what moves close by (a player, a vehicle) and are drawn every frame; further out
 * it's mostly ground, buildings and trees, and those take turns. A cascade skipped keeps its map and the matrix it was
 * drawn with (ShadowNode sets it as it draws): its shadows stay put, fitted to the frame before's view
 */
const SCHEDULE = [
  { every: 1, offset: 0 },
  { every: 1, offset: 0 },
  { every: 2, offset: 0 },
  { every: 2, offset: 1 },
]
/** A caster smaller across than this many of a cascade's texels is left out of its map: it would hardly show */
const MIN_TEXELS = 2

/** What of three's ShadowNode the culling wraps */
type RenderObjectFunction = (object: Object3D, ...rest: unknown[]) => void
interface ShadowNodeInternals {
  light: DirectionalLight
  shadow?: DirectionalLightShadow
  renderShadow(frame: unknown): void
  getShadowRenderObjectFunction(renderer: unknown, shadow: unknown): RenderObjectFunction
}

const _sphere = new Sphere()
const _p = new Vector3()

/**
 * `object`'s bounds in the world, or none for what they can't be trusted on: what isn't frustum culled (its bounds may
 * be stale), skinned meshes, instanced meshes whose bounds three hasn't computed yet
 */
function worldSphere(object: Object3D): Sphere | undefined {
  const mesh = object as Mesh & { boundingSphere?: Sphere | null }
  if (!mesh.frustumCulled || (mesh as unknown as SkinnedMesh).isSkinnedMesh)
    return undefined
  const sphere = (mesh as unknown as InstancedMesh).isInstancedMesh
    ? mesh.boundingSphere
    : mesh.geometry?.boundingSphere
  return sphere
    ? _sphere.copy(sphere).applyMatrix4(mesh.matrixWorld)
    : undefined
}

/** The sun light's shadow, times the factor */
class FactorShadowNode extends ShadowNode {
  constructor(light: DirectionalLight, private factor: SunlightFactor) {
    super(light, light.shadow)
  }

  override setup(builder: NodeBuilder) {
    return retype<'vec4'>(super.setup(builder)!).mul(this.factor(positionWorld))
  }
}

/** Three's cascades (CSMShadowNode), times the factor if there is one, and what each map draws culled (`cull`) */
class CascadeShadowNode extends CSMShadowNode {
  constructor(light: DirectionalLight, private factor: SunlightFactor | undefined, data: ConstructorParameters<typeof CSMShadowNode>[1]) {
    super(light, data)
  }

  override setup(builder: NodeBuilder) {
    const shadow = retype<'vec4'>(super.setup(builder)!)
    return this.factor
      ? shadow.mul(vec4(vec3(this.factor(positionWorld)), 1))
      : shadow
  }

  /**
   * What each cascade's map leaves out (once the cascades exist, after _init):
   *   - what lies wholly down-sun of every point the cascade shades: it can't shade any of them (on a terrain, whole
   *     tiles past the slice of the view, each a draw)
   *   - what's smaller across than MIN_TEXELS of its texels, past the nearest cascade: a far one's are metres wide
   */
  cull() {
    const nodes = (this as unknown as { _shadowNodes: ShadowNodeInternals[] })._shadowNodes
    nodes.forEach((node, i) => {
      const shadow = (node.shadow ?? node.light.shadow)!
      // for the draw underway: how far down-sun (m from its shadow camera) the points it shades reach, and the smallest
      // caster it draws (m)
      let reach = Infinity
      let smallest = 0
      const renderShadow = node.renderShadow.bind(node)
      node.renderShadow = (frame) => {
        shadow.updateMatrices(node.light) // as renderShadow does before it draws: this draw's camera
        const cam = shadow.camera as OrthographicCamera
        reach = this.receiverReach(i, cam)
        // the nearest keeps every caster: the player's and what's round them, however coarse its texels
        smallest = i === 0
          ? 0
          : MIN_TEXELS * (cam.right - cam.left) / shadow.mapSize.x
        renderShadow(frame)
      }
      const objectFunction = node.getShadowRenderObjectFunction.bind(node)
      let inner: RenderObjectFunction | undefined
      let outer: RenderObjectFunction | undefined
      node.getShadowRenderObjectFunction = (renderer, s) => {
        const f = objectFunction(renderer, s)
        if (f !== inner) {
          inner = f
          outer = (object, ...rest) => {
            const sphere = worldSphere(object)
            if (sphere) {
              if (2 * sphere.radius < smallest)
                return
              _p.copy(sphere.center).applyMatrix4(shadow.camera.matrixWorldInverse)
              if (-_p.z - sphere.radius > reach)
                return
            }
            f(object, ...rest)
          }
        }
        return outer!
      }
    })
  }

  /**
   * The greatest depth from `camera` (cascade `i`'s) of the points the cascade shades: its slice of the view, out to
   * where its fade into the next ends (CSMShadowNode's margin: 0.25 · edge² of the shadowed depth, half of it past each
   * edge), with some to spare
   */
  private receiverReach(i: number, camera: OrthographicCamera) {
    const view = this.camera as PerspectiveCamera | null
    const frustum = this.frustums[i]
    if (!view || !frustum)
      return Infinity
    const range = Math.min(this.maxFar, view.far) - view.near
    const last = i === this.frustums.length - 1
    let reach = -Infinity
    const at = (p: Vector3, extend: number) => {
      const depth = -p.z
      const e = depth / range
      const d = Math.max(view.near, depth + extend * 0.125 * e * e * range)
      _p.copy(p).multiplyScalar(d / depth).applyMatrix4(view.matrixWorld).applyMatrix4(camera.matrixWorldInverse)
      reach = Math.max(reach, -_p.z)
    }
    for (const p of frustum.vertices.near)
      at(p, -1)
    for (const p of frustum.vertices.far)
      at(p, last ? 0 : 1)
    return reach * 1.02 + 20
  }
}

/**
 * The world's sun light's shadow node: what the Sun wants (one square around the camera, or cascades) and what the
 * Clouds add (their shade, a factor on the sun), put together in the light's single `shadow.shadowNode`. Changing
 * either builds it anew and has the lit materials take it up (skySystem.rebuildSunShadow, which `rebuild` is)
 */
export class SunShadow {
  private cascades?: Cascades
  private factor?: SunlightFactor
  private node?: Node
  private light?: DirectionalLight
  private camera?: Camera
  private renderer?: Renderer
  /** the camera's projection the cascades were fitted to (fov, aspect, zoom, near, far) */
  private fitted = ''
  /** frames drawn, for SCHEDULE */
  private frame = 0

  constructor(private rebuild: () => void) {}

  /** The Clouds' shade on the sun, or none */
  setFactor(factor: SunlightFactor | undefined, light: DirectionalLight | undefined): void {
    if (factor === this.factor)
      return
    this.factor = factor
    this.apply(light)
  }

  /** The Sun's cascades, or none (its one square around the camera) */
  setCascades(cascades: Cascades | undefined, light: DirectionalLight | undefined, camera: Camera, renderer: Renderer): void {
    const same = JSON.stringify(cascades) === JSON.stringify(this.cascades)
    if (same && (!cascades || this.node))
      return
    this.cascades = cascades && { ...cascades }
    this.apply(light, camera, renderer)
  }

  /** The cascades, while there are any */
  get cascadeNode(): CSMShadowNode | undefined {
    return this.node instanceof CSMShadowNode
      ? this.node
      : undefined
  }

  /**
   * The shadows that draw the sun's maps: the cascades', or the light's own. To draw another view of the scene without
   * drawing them again for its camera (a mirror), turn their autoUpdate off around it
   */
  get shadows(): DirectionalLightShadow[] {
    const node = this.cascadeNode
    if (node)
      return node.lights.map(l => l.shadow as DirectionalLightShadow)
    return this.light
      ? [this.light.shadow]
      : []
  }

  private apply(light: DirectionalLight | undefined, camera = this.camera, renderer = this.renderer) {
    this.camera = camera
    this.renderer = renderer
    this.remove()
    if (!light)
      return
    const c = this.cascades
    if (c && c.count > 1 && camera && renderer) {
      const ends = cascadeEnds(c)
      const node = new CascadeShadowNode(light, this.factor, {
        cascades: c.count,
        maxFar: c.distance,
        mode: 'custom',
        lightMargin: c.margin,
        customSplitsCallback: (_count, _near, far, breaks) => breaks.push(...ends.map(end => Math.min(end / far, 1))),
      })
      node.fade = true // each cascade fades into the next, and the last one out
      // the cascades' maps are the light's shadow cloned (its map size and depth): each deep enough for the margin and
      // its slice of the view, seen along the sun
      const depth = c.margin + 2 * c.distance
      light.shadow.camera.near = 0.5
      light.shadow.camera.far = depth
      // the game's camera now: CSMShadowNode takes the camera of whatever draws it first, a sky's capture or a mirror
      ;(node as unknown as { _init(o: object): void })._init({ camera, renderer })
      node.cull()
      for (const l of node.lights) {
        const cam = l.shadow!.camera
        cam.near = 0.5
        cam.far = depth
        cam.updateProjectionMatrix()
      }
      this.fitted = ''
      this.node = node as unknown as Node
    }
    else if (this.factor) {
      this.node = new FactorShadowNode(light, this.factor) as unknown as Node
    }
    if (this.node)
      light.shadow.shadowNode = this.node
    this.light = light
    this.rebuild()
  }

  /**
   * Each frame with cascades: refitted to the camera's projection when it changed (a zoom, a resize: CSM fits only when
   * asked), which of them draw this frame (SCHEDULE), and each one's bias for its texels, so its shadows neither creep
   * off their casters nor show acne
   */
  update(): void {
    const node = this.cascadeNode
    const camera = node?.camera as PerspectiveCamera | null | undefined
    if (!node || !camera)
      return
    const projection = `${camera.fov}|${camera.aspect}|${camera.zoom}|${camera.near}|${camera.far}`
    if (projection !== this.fitted) {
      this.fitted = projection
      node.updateFrustums()
    }
    this.frame++
    node.lights.forEach((l, i) => {
      const shadow = l.shadow as DirectionalLightShadow
      const { every, offset } = SCHEDULE[i] ?? SCHEDULE[SCHEDULE.length - 1]
      shadow.autoUpdate = this.frame % every === offset
      // what the light's own shadow camera sees (a shadow-only layer, if the game has one), as when it's one square
      if (this.light)
        shadow.camera.layers.mask = this.light.shadow.camera.layers.mask
      const cam = shadow.camera as OrthographicCamera
      const texel = (cam.right - cam.left) / shadow.mapSize.x
      shadow.normalBias = texel * 1.5
      shadow.bias = -texel * 0.5 / (cam.far - cam.near)
    })
  }

  /** The node out of the light (put back as three's own), its cascades' lights out of the scene */
  private remove() {
    const node = this.node
    if (!node)
      return
    const shadow = this.light?.shadow
    if (shadow?.shadowNode === node)
      shadow.shadowNode = null // not deleted: three takes anything but null as a custom node
    if (node instanceof CSMShadowNode)
      node.dispose()
    this.node = undefined
  }

  /** Nothing of the Sun's or the Clouds' left */
  dispose(): void {
    this.cascades = undefined
    this.factor = undefined
    this.remove()
    this.rebuild()
  }
}
