import type GameObject from '../../World/GameObject'
import { Vector3 } from 'three'
import { registerNode } from '../../Graph/NodeRegistry'
import { asFloat } from '../../Graph/Nodes/values'
import { registerSceneObject } from '../../Scene/SceneObjectRegistry'
import { registerPrefab } from '../PrefabRegistry'
import Atmosphere from './Atmosphere'
import Clouds from './Clouds'
import Sky from './Sky'
import { registerSkyNodes } from './skyNodes'
import { skyPrefabType } from './skyState'
import { skySystem } from './skySystem'
import Sun from './Sun'
import Wind from './Wind'

type SkyObject = GameObject & { sceneProps(): Record<string, unknown> }

interface SkyPrefab {
  name: string
  create(position: Vector3, props?: Record<string, unknown>): SkyObject | null
  icon: string
}

const svg = (body: string) => `<svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`

/** In the order they're best dropped in: each builds on the ones before it, and works without them */
const PREFABS: SkyPrefab[] = [
  {
    name: 'Sun',
    create: (position, props) => Sun.create(position, props),
    icon: svg('<circle cx="32" cy="32" r="11" fill="#ffc94a"/><g stroke="#ffc94a" stroke-width="3" stroke-linecap="round"><path d="M32 8v8M32 48v8M8 32h8M48 32h8M15 15l6 6M43 43l6 6M15 49l6-6M43 21l6-6"/></g>'),
  },
  {
    name: 'Sky',
    create: (position, props) => Sky.create(position, props),
    icon: svg('<rect x="8" y="10" width="48" height="44" rx="6" fill="#4a9eff" opacity="0.35"/><path d="M8 38h48" stroke="#9fd0ff" stroke-width="2"/><circle cx="42" cy="24" r="5" fill="#fff4c2"/>'),
  },
  {
    name: 'Atmosphere',
    create: (position, props) => Atmosphere.create(position, props),
    icon: svg('<path d="M8 44 L22 28 L32 38 L42 24 L56 44 Z" fill="#7a8aa0" opacity="0.5"/><path d="M6 30h52M6 38h52M6 46h52" stroke="#cfe0f5" stroke-width="2" opacity="0.6"/>'),
  },
  {
    name: 'Wind',
    create: (position, props) => Wind.create(position, props),
    icon: svg('<g stroke="#9fd0ff" stroke-width="3" stroke-linecap="round" fill="none"><path d="M8 24h30a7 7 0 1 0-7-7"/><path d="M8 34h40a7 7 0 1 1-7 7"/><path d="M8 44h20"/></g>'),
  },
  {
    name: 'Clouds',
    create: (position, props) => Clouds.create(position, props),
    icon: svg('<path d="M18 44a10 10 0 0 1 1-20 13 13 0 0 1 25 2 9 9 0 0 1 2 18z" fill="#e8eef6"/><path d="M18 44h28" stroke="#9aa8b8" stroke-width="2"/>'),
  },
]

/** Nodes for what only draws (the Sky, the Atmosphere): on the client only, beside skyNodes' on both sides */
function registerClientSkyNodes() {
  registerNode({
    type: 'sky.setHaze',
    label: 'Set Haze',
    category: 'Atmosphere',
    description: 'How hazy the Atmosphere\'s air is: 1 crisp, 8 a summer haze, 30 fog-like. Client only',
    kinds: ['logic'],
    inputs: {
      run: { type: 'exec', label: '' },
      haze: { type: 'float', label: 'Haze', default: 8 },
    },
    outputs: {
      then: { type: 'exec', label: '' },
    },
    run: (inputs, context) => {
      const atmosphere = skySystem.get<Atmosphere>('atmosphere')
      if (atmosphere)
        atmosphere.setHaze(asFloat(inputs.haze))
      else
        context.log('There is no Atmosphere in the scene')
    },
  })
  registerNode({
    type: 'sky.setSkyBrightness',
    label: 'Set Sky Brightness',
    category: 'Sky',
    description: 'The Sky\'s brightness against the sun\'s (2.5 by default). Client only',
    kinds: ['logic'],
    inputs: {
      run: { type: 'exec', label: '' },
      brightness: { type: 'float', label: 'Brightness', default: 2.5 },
    },
    outputs: {
      then: { type: 'exec', label: '' },
    },
    run: (inputs, context) => {
      const sky = skySystem.get<Sky>('sky')
      if (sky)
        sky.setBrightness(asFloat(inputs.brightness))
      else
        context.log('There is no Sky in the scene')
    },
  })
}

/**
 * The sky's prefabs (Sun, Sky, Atmosphere, Wind, Clouds) in the editor's asset list, their scene object types, so a
 * scene saves their settings and loads them in a game, and their logic graph nodes. See skySystem for how they work
 * together, skyState for what the server shares
 */
export function registerSkyPrefabs(): void {
  registerSkyNodes()
  registerClientSkyNodes()
  for (const prefab of PREFABS) {
    registerPrefab({
      name: prefab.name,
      icon: prefab.icon,
      spawn(position) {
        const object = prefab.create(position)
        return object
          ? { object }
          : null
      },
    })
    registerSceneObject<SkyObject>({
      type: skyPrefabType(prefab.name),
      label: prefab.name,
      client: data => prefab.create(new Vector3(...data.transform.position), data.props),
      serialize: object => object.sceneProps(),
    })
  }
}
