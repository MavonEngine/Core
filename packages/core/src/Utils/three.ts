import type { Object3D } from 'three'
import { Mesh } from 'three'

/*
 * Type guards for three's objects. `instanceof Mesh` narrows to `Mesh<any, any, any>`: three's classes default their
 * type parameters only where they are written, so a guard gives the defaults (BufferGeometry, Material | Material[]).
 */

/** Whether `object` is a Mesh, typed with its default geometry and material types */
export function isMesh(object: Object3D): object is Mesh {
  return object instanceof Mesh
}

/** What the engine and the editor keep in an object's `userData` (three types it as `any`) */
export interface EngineUserData {
  /** One of the editor's own objects (gizmos, helpers): not part of the scene */
  isEditorInternal?: boolean
  /** The editor helper the object belongs to */
  editorHelper?: { mesh?: Object3D }
}

/** An object's `userData`, typed with the fields the engine uses */
export function engineUserData(object: Object3D): EngineUserData & Record<string, unknown> {
  return object.userData
}
