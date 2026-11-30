import type GameObject from '@mavonengine/core/World/GameObject'
import { Object3D } from 'three'

/** The Object3D the editor selects for a game object: its instance, or its editor helper's gizmo */
export function selectable(object: GameObject | undefined): Object3D | undefined {
  if (!object)
    return undefined
  const { instance, editorHelper } = object as { instance?: unknown, editorHelper?: { mesh: Object3D } }
  if (instance instanceof Object3D)
    return instance
  return editorHelper?.mesh
}
