import type { Camera, DirectionalLight, DirectionalLightShadow, Node, NodeBuilder, OrthographicCamera, PerspectiveCamera, Renderer } from 'three/webgpu'
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js'
import { positionWorld, vec3, vec4 } from 'three/tsl'
import { ShadowNode } from 'three/webgpu'

/** A factor on the sun's light at a world position (0..1): the Clouds' shade */
export type SunlightFactor = (position: Node) => Node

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

/** The sun light's shadow, times the factor */
class FactorShadowNode extends ShadowNode {
  constructor(light: DirectionalLight, private factor: SunlightFactor) {
    super(light, light.shadow)
  }

  setup(builder: NodeBuilder) {
    return (super.setup(builder) as any).mul(this.factor(positionWorld))
  }
}

/** Three's cascades (CSMShadowNode), times the factor if there is one */
class CascadeShadowNode extends CSMShadowNode {
  constructor(light: DirectionalLight, private factor: SunlightFactor | undefined, data: ConstructorParameters<typeof CSMShadowNode>[1]) {
    super(light, data)
  }

  setup(builder: NodeBuilder) {
    const shadow = super.setup(builder) as any
    return this.factor
      ? shadow.mul(vec4(vec3(this.factor(positionWorld) as any), 1))
      : shadow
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
  /** the camera's projection the cascades were fitted to (fov, aspect, zoom, near) */
  private fitted = ''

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

  private camera?: Camera
  private renderer?: Renderer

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
   * asked), and each cascade's bias for its texels, so its shadows neither creep off their casters nor show acne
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
    for (const l of node.lights) {
      const shadow = l.shadow as DirectionalLightShadow
      const cam = shadow.camera as OrthographicCamera
      const texel = (cam.right - cam.left) / shadow.mapSize.x
      shadow.normalBias = texel * 1.5
      shadow.bias = -texel * 0.5 / (cam.far - cam.near)
    }
  }

  /** The node out of the light (put back as three's own), its cascades' lights out of the scene */
  private remove() {
    const node = this.node
    if (!node)
      return
    const shadow = this.light?.shadow as { shadowNode?: unknown } | undefined
    if (shadow?.shadowNode === node)
      delete shadow.shadowNode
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
