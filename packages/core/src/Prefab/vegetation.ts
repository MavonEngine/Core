import type { Vector3 } from 'three'
import type { BrushHit } from '../Brushes/BrushRegistry'
import type GameScene from '../Scene/GameScene'

/*
 * Vegetation: prefabs painted with the editor's Vegetation brushes rather than placed one by one (grass, and whatever a
 * plugin adds). A kind of vegetation lives in layers, scene objects covering an area with a density painted into it.
 * The brush finds the layers under it, or has the kind make one, and paints them.
 */

/** One area of a vegetation kind, its density painted with the brush */
export interface VegetationLayer {
  /** Whether world `point` is in its area */
  covers(point: Vector3): boolean
  /** Paint (or with `erase`, take away) density in a disc around world `center`. `strength` and `falloff` are 0 – 1 */
  paint(center: Vector3, radius: number, strength: number, falloff: number, erase: boolean): void
  /** Its painted density, to put back on undo */
  snapshot(): unknown
  restore(snapshot: unknown): void
  /** The scene object's id */
  readonly id: string
}

export interface VegetationKind {
  /** The prefab's name, e.g. `Grass` */
  name: string
  label?: string
  /** Its layers in `scene` */
  layers(scene: GameScene): VegetationLayer[]
  /** A new layer for painting at `hit`, added to `scene`: undefined when it can't be made there */
  create(scene: GameScene, hit: BrushHit): VegetationLayer | undefined
}

const kinds = new Map<string, VegetationKind>()
const listeners = new Set<() => void>()

/** Make a kind of vegetation paintable, e.g. a prefab with `category: 'vegetation'`. Again: replaces it */
export function registerVegetation(kind: VegetationKind): void {
  kinds.set(kind.name, kind)
  listeners.forEach(listener => listener())
}

export function unregisterVegetation(name: string): void {
  if (kinds.delete(name))
    listeners.forEach(listener => listener())
}

/** Called when kinds come or go. Returns the unsubscribe */
export function subscribeVegetation(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getVegetation(name?: string): VegetationKind | undefined {
  return name
    ? kinds.get(name)
    : kinds.values().next().value
}

export function getVegetationKinds(): VegetationKind[] {
  return [
    ...kinds.values(),
  ]
}
