import type { VegetationLayer } from '../Prefab/vegetation'
import type { SceneObjectData } from '../Scene/types'
import type { BrushContext, BrushDefinition, BrushHit, BrushOption, BrushStroke } from './BrushRegistry'
import { getVegetation, getVegetationKinds } from '../Prefab/vegetation'

/*
 * The Vegetation brushes: paint and erase the density of the vegetation prefabs (category 'vegetation', see
 * Prefab/vegetation), e.g. Grass. Painting where no layer of the picked kind is makes one: over the whole terrain on a
 * terrain, else a square around the brush.
 */

const VEGETATION = 0x6FDCAE

const ICONS = {
  paint: [
    'M12 21c0-6-2-10-6-13',
    'M12 21c0-7 2-11 6-15',
    'M12 21c0-4-1-7-3-9',
    'M4 21h16',
  ],
  erase: ['M16 3l5 5-11 11H5v-5z', 'M13 21h8'],
}

/** Each stamp's share of the brush's strength: the editor stamps a stroke densely, so they add up */
const STAMP_SHARE = 0.35

function kindOption(): BrushOption {
  const kinds = getVegetationKinds()
  return {
    type: 'select',
    key: 'kind',
    label: 'vegetation',
    options: kinds.map(kind => ({ value: kind.name, label: kind.label ?? kind.name })),
    default: kinds[0]?.name ?? '',
  }
}

interface Touched {
  layer: VegetationLayer
  before: unknown
  /** Made by this stroke: undo takes it out of the scene again */
  created?: boolean
}

/** A stroke painting (or erasing) the picked kind of vegetation, undone by putting back the layers' density */
function vegetationStroke(firstHit: BrushHit, context: BrushContext, erase: boolean): BrushStroke | undefined {
  // The one picked, or the first there is when it's gone
  const kind = getVegetation(String(context.options.kind ?? '') || undefined) ?? getVegetation()
  if (!kind) {
    context.logger?.warn('There is no vegetation to paint: add a vegetation prefab such as Grass')
    return undefined
  }
  const scene = context.scene
  const touched = new Map<string, Touched>()
  const touch = (layer: VegetationLayer, created = false) => {
    if (!touched.has(layer.id)) {
      touched.set(layer.id, {
        layer,
        before: layer.snapshot(),
        created,
      })
    }
  }

  // Painting where there's no layer yet makes one; erasing never does
  if (!erase && !kind.layers(scene).some(layer => layer.covers(firstHit.point))) {
    const layer = kind.create(scene, firstHit)
    if (!layer) {
      context.logger?.warn(`Can't make a ${kind.label ?? kind.name} layer here`)
      return undefined
    }
    touch(layer, true)
  }

  return {
    stamp(hit, ctx) {
      const { radius, strength, falloff } = ctx.settings
      const remove = erase !== ctx.invert
      for (const layer of kind.layers(scene)) {
        if (!layer.covers(hit.point) && !layer.covers(hit.point.clone().setX(hit.point.x + radius)) && !layer.covers(hit.point.clone().setX(hit.point.x - radius)))
          continue
        touch(layer)
        layer.paint(hit.point, radius, strength * STAMP_SHARE, falloff, remove)
      }
    },
    end() {
      if (!touched.size)
        return
      const changes = [
        ...touched.values(),
      ].map(t => ({
        ...t,
        after: t.layer.snapshot(),
        data: scene.get(t.layer.id)?.data,
      }))
      // Each layer as it is now: a layer made by this stroke is taken out on undo and made again on redo
      const layerOf = (change: typeof changes[number]): VegetationLayer | undefined => {
        const object = scene.get(change.layer.id)?.object as VegetationLayer | undefined
        return object ?? change.layer
      }
      return {
        undo() {
          for (const change of changes) {
            if (change.created)
              scene.remove(change.layer.id)
            else
              layerOf(change)?.restore(change.before)
          }
        },
        redo() {
          for (const change of changes) {
            if (change.created && change.data && !scene.get(change.layer.id)) {
              const data: SceneObjectData = change.data
              scene.create(data.type, {
                ...structuredClone(data),
                id: change.layer.id,
              })
            }
            layerOf(change)?.restore(change.after)
          }
        },
      }
    },
  }
}

export function vegetationBrushes(): BrushDefinition[] {
  return [
    {
      name: 'vegetation.paint',
      label: 'Paint',
      group: 'Vegetation',
      icon: ICONS.paint,
      description: 'Paint vegetation (grass, models marked as vegetation) where you drag: thicker the longer you paint. Shift thins it out',
      target: 'surface',
      color: VEGETATION,
      options: [
        kindOption(),
      ],
      begin: (hit, context) => vegetationStroke(hit, context, false),
    },
    {
      name: 'vegetation.erase',
      label: 'Erase',
      group: 'Vegetation',
      icon: ICONS.erase,
      description: 'Thin out vegetation where you drag. Shift paints it',
      target: 'surface',
      color: VEGETATION,
      options: [
        kindOption(),
      ],
      begin: (hit, context) => vegetationStroke(hit, context, true),
    },
  ]
}
