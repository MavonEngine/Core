import type { VegetationGroup } from '@mavonengine/core/Prefab/Foliage/vegetationGroupData'
import { VEGETATION_PATH } from '@mavonengine/core/Plugins/types'
import { parseVegetationGroup } from '@mavonengine/core/Prefab/Foliage/vegetationGroupData'
import { registerVegetationGroup } from '@mavonengine/core/Prefab/Foliage/vegetationGroups'

/** The project's vegetation groups (`vegetation/<name>.vegetation.json`). Empty outside the dev server */
export async function fetchVegetationGroups(): Promise<VegetationGroup[]> {
  try {
    const res = await fetch(VEGETATION_PATH, { cache: 'no-store' })
    if (!res.ok)
      return []
    const { groups } = await res.json() as { groups: unknown[] }
    return groups.flatMap((raw) => {
      try {
        return [
          parseVegetationGroup(raw),
        ]
      }
      catch {
        return []
      }
    })
  }
  catch {
    return []
  }
}

/** The project's vegetation groups, made paintable with the Vegetation brushes */
export async function loadVegetationGroups(): Promise<VegetationGroup[]> {
  const groups = await fetchVegetationGroups()
  groups.forEach(registerVegetationGroup)
  return groups
}

async function post(body: object): Promise<void> {
  const res = await fetch(VEGETATION_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(error ?? `${res.status} ${res.statusText}`)
  }
}

/** Save to `vegetation/<name>.vegetation.json` */
export function saveVegetationGroup(group: VegetationGroup): Promise<void> {
  return post({ name: group.name, group })
}

export function deleteVegetationGroup(name: string): Promise<void> {
  return post({ name, delete: true })
}
