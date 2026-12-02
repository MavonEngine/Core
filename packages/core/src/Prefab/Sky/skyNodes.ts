import type { NodeDefinition, NodeRunContext, PortSpec } from '../../Graph/NodeRegistry'
import type { GraphKind, GraphValue } from '../../Graph/types'
import { Vector3 } from 'three'
import { triggerGraphEvent } from '../../Graph/Logic/logicGraphObject'
import { registerNode } from '../../Graph/NodeRegistry'
import { asFloat, asVector } from '../../Graph/Nodes/values'
import { cloudDensityAt } from './cloudNoise'
import { skyState } from './skyState'

/*
 * Logic graph nodes for the sky's state (skyState): the time of day, the wind and the cloud layer. On both sides: a
 * graph on the server reads and sets what every player sees, one on the client in single player or the editor its own.
 * A client following a server doesn't set anything (the server would set it back): it logs why instead.
 */

const LOGIC: GraphKind[] = ['logic']
const _p = new Vector3()
const exec: PortSpec = { type: 'exec', label: '' }
const run = { run: exec }
const then = { then: exec }

/** Can this side change the sky? Logs why not */
function canSet(part: 'clock' | 'wind' | 'clouds', prefab: string, context: NodeRunContext): boolean {
  if (!skyState[part]) {
    context.log(`There is no ${prefab} in the scene`)
    return false
  }
  if (skyState.authority === 'remote') {
    context.log(`The server decides the ${prefab}'s state: set it from a graph that runs on the server`)
    return false
  }
  return true
}

function event(type: string, label: string, description: string, outputs: Record<string, PortSpec> = {}): NodeDefinition {
  return {
    type: `sky.${type}`,
    label,
    category: 'Sun',
    description,
    kinds: LOGIC,
    trigger: `sky.${type}`,
    inputs: {},
    outputs: {
      ...then,
      ...outputs,
    },
    run: (_, { event }) => ({ outputs: event as Record<string, GraphValue> }),
  }
}

export const SKY_NODES: NodeDefinition[] = [
  // ---- Sun
  {
    type: 'sky.timeOfDay',
    label: 'Time of Day',
    category: 'Sun',
    description: 'The Sun\'s time of day in hours (0 to 24), and the whole hour',
    kinds: LOGIC,
    inputs: {},
    outputs: {
      time: { type: 'float', label: 'Time' },
      hour: { type: 'int', label: 'Hour' },
    },
    eval: () => ({
      time: skyState.time,
      hour: Math.floor(skyState.time),
    }),
  },
  {
    type: 'sky.setTimeOfDay',
    label: 'Set Time of Day',
    category: 'Sun',
    description: 'Jump to a time of day (hours)',
    kinds: LOGIC,
    inputs: {
      ...run,
      time: { type: 'float', label: 'Time', default: 12 },
    },
    outputs: then,
    run: (inputs, context) => {
      if (canSet('clock', 'Sun', context))
        skyState.setTime(asFloat(inputs.time))
    },
  },
  {
    type: 'sky.setDayLength',
    label: 'Set Day Length',
    category: 'Sun',
    description: 'Real minutes a whole day takes, 0 to hold the time',
    kinds: LOGIC,
    inputs: {
      ...run,
      minutes: { type: 'float', label: 'Minutes', default: 20 },
    },
    outputs: then,
    run: (inputs, context) => {
      if (canSet('clock', 'Sun', context)) {
        skyState.setClock({
          dayLength: Math.max(0, asFloat(inputs.minutes)),
        })
      }
    },
  },
  {
    type: 'sky.sun',
    label: 'Sun',
    category: 'Sun',
    description: 'Towards the sun, how much daylight there is (0 night to 1 day) and whether it\'s night',
    kinds: LOGIC,
    inputs: {},
    outputs: {
      direction: { type: 'vec3', label: 'Direction' },
      daylight: { type: 'float', label: 'Daylight' },
      night: { type: 'bool', label: 'Is Night' },
    },
    eval: () => ({
      direction: skyState.sunDirection.toArray(),
      daylight: skyState.daylight,
      night: skyState.sunDirection.y < 0,
    }),
  },
  {
    type: 'sky.moon',
    label: 'Moon',
    category: 'Sun',
    description: 'Towards the moon, and its phase: 0 new, 0.5 full',
    kinds: LOGIC,
    inputs: {},
    outputs: {
      direction: { type: 'vec3', label: 'Direction' },
      phase: { type: 'float', label: 'Phase' },
    },
    eval: () => ({
      direction: skyState.moonDirection.toArray(),
      phase: skyState.moonAge,
    }),
  },
  event('sunrise', 'On Sunrise', 'When the sun comes up over the horizon'),
  event('sunset', 'On Sunset', 'When the sun goes down below the horizon'),
  event('hour', 'On Hour', 'Every time the clock passes a whole hour', {
    hour: { type: 'int', label: 'Hour' },
  }),

  // ---- Wind
  {
    type: 'sky.wind',
    label: 'Wind',
    category: 'Wind',
    description: 'The air\'s velocity (m/s) and speed, gusts included',
    kinds: LOGIC,
    inputs: {},
    outputs: {
      velocity: { type: 'vec3', label: 'Velocity' },
      speed: { type: 'float', label: 'Speed' },
    },
    eval: () => ({
      velocity: skyState.windVelocity.toArray(),
      speed: skyState.windVelocity.length(),
    }),
  },
  {
    type: 'sky.setWind',
    label: 'Set Wind',
    category: 'Wind',
    description: 'The mean speed (m/s) and the bearing it blows from (degrees, 0 from -z, 90 from +x)',
    kinds: LOGIC,
    inputs: {
      ...run,
      speed: { type: 'float', label: 'Speed', default: 5 },
      from: { type: 'float', label: 'From', default: 270 },
      gustiness: { type: 'float', label: 'Gustiness', default: 0.3 },
    },
    outputs: then,
    run: (inputs, context) => {
      if (canSet('wind', 'Wind', context)) {
        skyState.setWind({
          speed: Math.max(0, asFloat(inputs.speed)),
          from: asFloat(inputs.from),
          gustiness: Math.max(0, asFloat(inputs.gustiness)),
        })
      }
    },
  },

  // ---- Clouds
  {
    type: 'sky.setCloudCoverage',
    label: 'Set Cloud Coverage',
    category: 'Clouds',
    description: 'How much of the sky the clouds cover, 0 to 1',
    kinds: LOGIC,
    inputs: {
      ...run,
      coverage: { type: 'float', label: 'Coverage', default: 0.5 },
    },
    outputs: then,
    run: (inputs, context) => {
      if (canSet('clouds', 'Clouds', context)) {
        skyState.setClouds({
          coverage: Math.min(1, Math.max(0, asFloat(inputs.coverage))),
        })
      }
    },
  },
  {
    type: 'sky.cloudDensity',
    label: 'Cloud Density At',
    category: 'Clouds',
    description: 'How thick the clouds are at a point, 0 (clear) to 1: e.g. whether something is inside one',
    kinds: LOGIC,
    inputs: {
      position: {
        type: 'vec3',
        label: 'Position',
        default: [0, 0, 0],
      },
    },
    outputs: {
      density: { type: 'float', label: 'Density' },
    },
    eval: (inputs) => {
      const layer = skyState.clouds
      return {
        density: layer
          ? cloudDensityAt(_p.fromArray(asVector(inputs.position, 3)), layer, skyState.windOffset, skyState.cloudTime)
          : 0,
      }
    },
  },
]

let registered = false

/** The sky's nodes, and its events into the logic graphs on this side. Once per side */
export function registerSkyNodes(): void {
  if (registered)
    return
  registered = true
  for (const node of SKY_NODES)
    registerNode(node)
  skyState.on('sunrise', () => triggerGraphEvent('sky.sunrise'))
  skyState.on('sunset', () => triggerGraphEvent('sky.sunset'))
  skyState.on('hour', (hour: number) => triggerGraphEvent('sky.hour', { hour }))
}
