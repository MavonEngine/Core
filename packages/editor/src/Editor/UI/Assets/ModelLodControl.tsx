import type { Object3D } from 'three'
import { autoLodUnsupported, modelMeshes } from '@mavonengine/core/AutoLod/autoLodModel'
import { loadModelLodSettings, modelLodSettings, onModelLodSettings, setModelLodSettings } from '@mavonengine/core/AutoLod/modelLodSettings'
import { useEffect, useMemo, useReducer } from 'react'
import styles from './AssetStats.module.css'

function fmt(n: number) {
  return n >= 1000
    ? `${(n / 1000).toFixed(n >= 100_000
      ? 0
      : 1)}k`
    : String(n)
}

/**
 * The model's Auto LOD cap: the most triangles it draws however close, wherever it's used (placed Models and painted
 * vegetation with Auto LOD on). Changing it updates every instance in the scene and saves it next to the model
 */
export default function ModelLodControl({ resource, model }: { resource: string, model: Object3D }) {
  // The triangles of the meshes Auto LOD takes: small, skinned and other meshes stay as they are
  const full = useMemo(() => modelMeshes(model)
    .filter(mesh => !autoLodUnsupported(mesh))
    .reduce((sum, mesh) => sum + (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3, 0), [model])
  const [, rerender] = useReducer((n: number) => n + 1, 0)

  useEffect(() => {
    let live = true
    void loadModelLodSettings(resource).then(() => live && rerender())
    const off = onModelLodSettings((changed) => {
      if (changed === resource)
        rerender()
    })
    return () => {
      live = false
      off()
    }
  }, [resource])

  if (!full) {
    return (
      <div className={styles.stat} title="Too few triangles, skinned or morphing: drawn as it is">
        <span className={styles.label}>Auto LOD</span>
        <span className={styles.value}>—</span>
      </div>
    )
  }

  const value = modelLodSettings(resource).maxTriangles || full
  return (
    <div className={styles.stat} title="Auto LOD's finest detail for this model, wherever it's used: it gets coarser from here with distance">
      <span className={styles.label}>LOD max tris</span>
      <span className={styles.value}>
        {value >= full
          ? 'full'
          : fmt(value)}
      </span>
      <input
        className={styles.range}
        type="range"
        min={0}
        max={full}
        step={Math.max(1, Math.round(full / 200))}
        value={value}
        onChange={(e) => {
          const v = Number(e.target.value)
          setModelLodSettings(resource, {
            maxTriangles: v >= full
              ? 0
              : Math.max(1, Math.round(v)),
          })
        }}
      />
    </div>
  )
}
