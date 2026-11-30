import type Game from '@mavonengine/core/Game'
import type { Object3D } from 'three'
import type { DropHandler } from './panel'
import type { ImportedAsset } from './shared'
import { Mesh, Vector2 } from 'three'
import { hdriResource } from './shared'

/*
 * Dropping an ambientCG card on the viewport: a material's graph goes on the primitive it lands on, an HDRI becomes the
 * scene's environment. Both through the active scene, so saving the scene keeps them.
 */

const PRIMITIVE_PREFIX = 'Primitive:'

type DropGame = Pick<Game, 'activeScene' | 'rayCaster' | 'camera' | 'scene' | 'canvas'>

export interface DropTarget {
  /** The id of the scene object under the cursor, with its type */
  object?: { id: string, type: string }
}

/** What was under the cursor, worked out on the drop: the import that follows takes a while */
export function dropTarget(game: DropGame, clientX: number, clientY: number): DropTarget {
  const rect = game.canvas.getBoundingClientRect()
  game.rayCaster.setFromCamera(new Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  ), game.camera.instance)

  const scene = game.activeScene
  if (!scene)
    return {}
  // The nearest mesh that is part of the scene, past helpers and gizmos
  for (const hit of game.rayCaster.intersectObjects(game.scene.children, true)) {
    if (!(hit.object instanceof Mesh))
      continue
    const entry = scene.entryOfObject3D(hit.object as Object3D)
    if (entry) {
      return {
        object: { id: entry.data.id, type: entry.data.type },
      }
    }
  }
  return {}
}

/**
 * Give the primitive it was dropped on the import's material, or light the scene with an HDRI. Returns what happened,
 * throws when it can't
 */
export function placeDropped(game: Pick<Game, 'activeScene'>, entry: ImportedAsset, target: DropTarget): string {
  const scene = game.activeScene
  if (!scene)
    throw new Error(`Imported ${entry.name}. Open a scene to drop it in`)

  if (entry.kind === 'hdris') {
    // Its intensity, rotation and blur stay as they were set for the last one
    scene.setSettings({
      environment: {
        intensity: 1,
        background: true,
        ...scene.settings.environment,
        resource: hdriResource(entry.id),
      },
    })
    return `Lit the scene with ${entry.name}`
  }
  const object = target.object
  if (!object?.type.startsWith(PRIMITIVE_PREFIX))
    throw new Error(`Imported ${entry.name}. Drop it on a primitive (a plane, box, sphere…) to give it the material`)
  scene.setProps(object.id, { materialGraph: entry.graph })
  return `Gave ${object.id} the material ${entry.graph}`
}

/** The panel's drop handler for this game */
export function dropHandler(game: Game, afterPlace: () => void): DropHandler<DropTarget> {
  return {
    canvas: game.canvas,
    target: (x, y) => dropTarget(game, x, y),
    place: (entry, target) => {
      const message = placeDropped(game, entry, target)
      afterPlace()
      return message
    },
  }
}
