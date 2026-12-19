import type { Material, Object3D } from 'three'
import type { ShadeMode } from '../Editor'
import { isAutoLodMesh } from '@mavonengine/core/AutoLod/AutoLodMesh'
import { isMesh } from '@mavonengine/core/Utils/three'
import { MeshBasicMaterial } from 'three'

/** What meshes without Auto LOD show in the `lod` mode */
const LOD_OTHER_COLOR = 0x6B6B6B

export function applyShadeMode(
  root: Object3D,
  mode: ShadeMode,
  originalMaterials: Map<string, Material | Material[]>,
  shadeOverrideMaterials: Map<string, MeshBasicMaterial>,
  flatColors: Map<string, number>,
) {
  root.traverse((child) => {
    if (!isMesh(child))
      return

    // Auto LOD meshes show their levels themselves (see `setAutoLodView()`): with their own material underneath
    if (mode === 'solid' || (mode === 'lod' && isAutoLodMesh(child))) {
      shadeOverrideMaterials.get(child.uuid)?.dispose()
      shadeOverrideMaterials.delete(child.uuid)

      const original = originalMaterials.get(child.uuid)
      if (original) {
        child.material = original
        originalMaterials.delete(child.uuid)
      }
    }
    else {
      if (!originalMaterials.has(child.uuid))
        originalMaterials.set(child.uuid, child.material)

      shadeOverrideMaterials.get(child.uuid)?.dispose()

      if (!flatColors.has(child.uuid))
        flatColors.set(child.uuid, Math.random() * 0xFFFFFF)

      const color = mode === 'lod'
        ? LOD_OTHER_COLOR
        : flatColors.get(child.uuid)
      const mat = new MeshBasicMaterial(
        mode === 'wireframe'
          ? { wireframe: true, color }
          : { color },
      )
      shadeOverrideMaterials.set(child.uuid, mat)
      child.material = mat
    }
  })
}
