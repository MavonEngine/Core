import type { BrushHit } from '../../Brushes/BrushRegistry'
import type GameScene from '../../Scene/GameScene'
import type { VegetationLayer } from '../vegetation'
import type { VegetationGroup } from './vegetationGroupData'
import { Vector3 } from 'three'
import { registerVegetation, unregisterVegetation } from '../vegetation'
import Foliage from './Foliage'
import { FOLIAGE_DEFAULTS, FOLIAGE_TYPE } from './foliageData'

/*
 * Vegetation groups (vegetationGroupData.ts) as kinds of vegetation: the Vegetation brushes paint each into Foliage
 * layers of its own, which grow its models.
 */

/** The name of a group's kind among the Vegetation brushes' */
export function groupKind(name: string): string {
  return `Foliage:${name}`
}

/** The Foliage layers of a scene painted with group `name` */
export function groupLayers(scene: GameScene, name: string): Foliage[] {
  return scene.getEntries()
    .map(entry => entry.object)
    .filter((object): object is Foliage => object instanceof Foliage && object.props.group === name)
}

/** A layer of `group` for painting at `hit`: over the whole terrain there, else a square around the point */
function createLayer(group: VegetationGroup, scene: GameScene, hit: BrushHit): VegetationLayer | undefined {
  let centre = hit.point.clone()
  let size = 64
  if (hit.terrain) {
    centre = hit.terrain.toWorld(new Vector3(0, 0, 0))
    size = hit.terrain.heightmap.size * hit.terrain.worldScale
  }
  // Smaller cells for groups of many small plants
  const busiest = Math.max(0, ...group.entries.map(e => e.countPer100m2))
  const entry = scene.create(FOLIAGE_TYPE, {
    transform: {
      position: centre.toArray(),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    },
    props: {
      ...FOLIAGE_DEFAULTS,
      group: group.name,
      entries: structuredClone(group.entries),
      cellSize: busiest >= 100
        ? 0.5
        : 1,
      size: Math.ceil(size),
    },
  })
  return entry?.object instanceof Foliage
    ? entry.object
    : undefined
}

/** Make a group paintable with the Vegetation brushes. Again for the same name: its new entries */
export function registerVegetationGroup(group: VegetationGroup): void {
  registerVegetation({
    name: groupKind(group.name),
    label: group.name,
    layers: scene => groupLayers(scene, group.name),
    create: (scene, hit) => createLayer(group, scene, hit),
  })
}

export function unregisterVegetationGroup(name: string): void {
  unregisterVegetation(groupKind(name))
}

/** A group's entries, changed in the editor, for the layers painted with it in `scene`. Whether any changed */
export function applyVegetationGroup(scene: GameScene, group: VegetationGroup): boolean {
  return groupLayers(scene, group.name).map(layer => layer.setEntries(group.entries)).some(Boolean)
}
