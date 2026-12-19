import type { Material, Matrix4 } from 'three'
import type { Node } from 'three/webgpu'
import * as tsl from 'three/tsl'
import Game from '../Game'
import { windFieldTexture } from '../Prefab/Sky/windFieldNode'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const { attribute, clamp, float, Fn, length, max, min, modelWorldMatrix, positionLocal, select, sin, uniform, vec2, vec3, vec4 } = tsl
type N = Node

/** Where a model sits in itself, so its vertices know how high up it they are */
export interface SwayShape {
  /** The part's place in the model (ScatterLayer's partMatrix) */
  partMatrix: Matrix4
  /** The model's bottom and height (m, its own space) */
  bottom: number
  height: number
  /** How much it bends (ScatterBrushEntry.wind) */
  wind: number
}

/** Properties of a material not copied onto its swaying copy: its identity, and three's type flags */
const OWN = new Set([
  'id',
  'uuid',
  'type',
  'version',
  'userData',
])

/**
 * A copy of `material` whose vertices bend in the wind (the wind field, place by place, as the grass reads it): more the
 * higher up the model they are, so a trunk stays put while the crown moves, with a little flutter of their own. For
 * painted vegetation (a scatter group with wind). The model's own material is left alone. Undefined when three has no
 * node material for it
 */
export function swayingMaterial(material: Material, shape: SwayShape): Material | undefined {
  const renderer = Game.instance().renderer.instance as unknown as { library: { getMaterialNodeClass(type: string): (new () => Material) | null } }
  const NodeClass = (material as { isNodeMaterial?: boolean }).isNodeMaterial
    ? material.constructor as new () => Material
    : renderer.library.getMaterialNodeClass(material.type)
  if (!NodeClass)
    return undefined
  const copy = new NodeClass() as Material & Record<string, unknown>
  for (const key of Object.keys(material)) {
    if (OWN.has(key))
      continue
    try {
      copy[key] = (material as unknown as Record<string, unknown>)[key]
    }
    catch {
      // A read-only property: the copy keeps its own
    }
  }
  copy.name = `${material.name} (swaying)`

  const partMatrix = uniform(shape.partMatrix)
  const wind = windFieldTexture()
  const strength = shape.wind
  const height = Math.max(shape.height, 0.01)
  ;(copy as { positionNode?: N }).positionNode = Fn(() => {
    // How high up the model this vertex is, 0 at its foot, 1 at its top
    const inModel = partMatrix.mul(vec4(attribute('position', 'vec3'), 1)).xyz
    const h = clamp(inModel.y.sub(shape.bottom).div(height), 0, 1).toVar()
    const world = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz.toVar()
    const air = wind.sample(world.xz).toVar()
    const speed = length(air).toVar()
    const dir = select(speed.greaterThan(0.01), air.div(max(speed, 0.01)), vec2(1, 0))
    // Bent down the wind, along a curve (the square of the height), as far as a fraction of the model's height
    const bend = min(speed.div(12), 1.5).mul(strength).mul(h.mul(h)).mul(height * 0.12)
    // A flutter of its own, faster in the leaves at the top, stronger in a stronger wind
    const flutter = sin(wind.field.time.mul(2.7).add(world.x.mul(0.9)).add(world.z.mul(0.7))).mul(min(speed.div(8), 1)).mul(strength).mul(h).mul(0.04)
    const side = vec2(dir.y.negate(), dir.x)
    const offset = dir.mul(bend).add(side.mul(flutter))
    // Down a little as it leans, so it keeps about its length
    const drop = bend.mul(bend).div(float(height).mul(h).mul(2).max(0.01))
    return positionLocal.add(vec3(offset.x, drop.negate(), offset.y))
  })()
  return copy
}
