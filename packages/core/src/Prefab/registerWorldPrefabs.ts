import type { BrushHit } from '../Brushes/BrushRegistry'
import type GameScene from '../Scene/GameScene'
import type { VegetationLayer } from './vegetation'
import { Vector3 } from 'three'
import { registerSceneObject } from '../Scene/SceneObjectRegistry'
import Foliage from './Foliage/Foliage'
import { FOLIAGE_TYPE } from './Foliage/foliageData'
import Grass from './Grass/Grass'
import { GRASS_DEFAULTS, GRASS_TYPE } from './Grass/grassData'
import { registerPrefab } from './PrefabRegistry'
import { registerVegetation } from './vegetation'
import Water, { WATER_TYPE } from './Water/Water'

const svg = (body: string) => `<svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`

const GRASS_ICON = svg('<g stroke="#6fdcae" stroke-width="3" stroke-linecap="round"><path d="M32 54 Q30 40 25 22"/><path d="M32 54 Q35 38 41 18"/><path d="M28 54 Q20 44 13 32"/><path d="M36 54 Q45 45 52 33"/></g><path d="M8 54h48" stroke="#6fdcae" stroke-width="2" opacity="0.4"/>')
const WATER_ICON = svg('<g stroke="#4a9eff" stroke-width="3" fill="none" stroke-linecap="round"><path d="M8 24 Q16 16 24 24 T40 24 T56 24"/><path d="M8 36 Q16 28 24 36 T40 36 T56 36" opacity="0.7"/><path d="M8 48 Q16 40 24 48 T40 48 T56 48" opacity="0.4"/></g>')

/** The grass layers of a scene */
function grassLayers(scene: GameScene): Grass[] {
  return scene.getEntries().map(entry => entry.object).filter((object): object is Grass => object instanceof Grass)
}

/** A grass layer for painting at `hit`: over the whole terrain there, else a square around the point */
function createGrassLayer(scene: GameScene, hit: BrushHit): VegetationLayer | undefined {
  let centre = hit.point.clone()
  let size = 64
  if (hit.terrain) {
    centre = hit.terrain.toWorld(new Vector3(0, 0, 0))
    size = hit.terrain.heightmap.size * hit.terrain.worldScale
  }
  const entry = scene.create(GRASS_TYPE, {
    transform: {
      position: centre.toArray(),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    },
    props: {
      ...GRASS_DEFAULTS,
      height: [...GRASS_DEFAULTS.height],
      size: Math.ceil(size),
    },
  })
  return entry?.object instanceof Grass
    ? entry.object
    : undefined
}

/**
 * The world's prefabs besides the sky's: Grass (vegetation, painted with the Vegetation brushes) and Water, each a
 * scene object type that saves its settings and a prefab in the editor's asset list. And Foliage, the layers models
 * marked as vegetation grow in
 */
export function registerWorldPrefabs(): void {
  registerPrefab({
    name: 'Grass',
    category: 'vegetation',
    icon: GRASS_ICON,
    spawn: position => ({
      object: new Grass({
        transform: {
          position: position.toArray(),
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      }),
    }),
  })
  registerSceneObject<Grass>({
    type: GRASS_TYPE,
    label: 'Grass',
    client: data => new Grass(data),
    serialize: grass => grass.sceneProps(),
  })
  registerVegetation({
    name: 'Grass',
    layers: grassLayers,
    create: createGrassLayer,
  })
  // Models marked as vegetation grow in these: made by the Vegetation brushes, not from the asset list
  registerSceneObject<Foliage>({
    type: FOLIAGE_TYPE,
    label: 'Foliage',
    client: data => new Foliage(data),
    serialize: foliage => foliage.sceneProps(),
  })

  registerPrefab({
    name: 'Water',
    category: 'environment',
    icon: WATER_ICON,
    spawn: position => ({
      object: new Water({
        transform: {
          position: position.toArray(),
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      }),
    }),
  })
  registerSceneObject<Water>({
    type: WATER_TYPE,
    label: 'Water',
    client: data => new Water(data),
    serialize: water => water.sceneProps(),
  })
}
