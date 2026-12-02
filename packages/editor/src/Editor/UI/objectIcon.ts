import type { IconName } from './Icon'

export interface ObjectIcon {
  icon: IconName
  color: string
}

const LIGHT: ObjectIcon = { icon: 'sun', color: 'var(--warn)' }
const MESH: ObjectIcon = { icon: 'cube', color: 'var(--accent-text)' }
const VEGETATION: ObjectIcon = { icon: 'tree', color: 'var(--vegetation)' }

/**
 * The outliner's icon for a scene object type (`Light:AmbientLight`, `Primitive:Plane`, `TreeField`…) or a three.js
 * type (`DirectionalLight`, `Mesh`, `Group`…): lights amber, meshes and planes accent, vegetation green, logic grey
 */
export function objectIcon(type: string): ObjectIcon {
  const name = type.toLowerCase()
  if (name.includes('ambientlight'))
    return { ...LIGHT, icon: 'ambientLight' }
  if (name.includes('light'))
    return LIGHT
  if (name.includes('logic') || name.includes('graph'))
    return { icon: 'graph', color: 'var(--text-3)' }
  if (name.includes('tree') || name.includes('forest') || name.includes('scatter') || name.includes('grass') || name.includes('vegetation'))
    return VEGETATION
  if (name.includes('plane') || name.includes('terrain'))
    return { ...MESH, icon: 'plane' }
  if (name.includes('npc') || name.includes('player') || name.includes('character'))
    return { ...MESH, icon: 'figure' }
  if (name.includes('camera'))
    return { ...MESH, icon: 'camera' }
  if (name.includes('audio') || name.includes('sound'))
    return { ...MESH, icon: 'sound' }
  if (name.includes('particle') || name.includes('emitter'))
    return { icon: 'sparkle', color: 'var(--server)' }
  if (name === 'points')
    return { icon: 'points', color: 'var(--server)' }
  if (name === 'group' || name === 'scene')
    return { icon: 'folder', color: 'var(--text-3)' }
  return MESH
}
