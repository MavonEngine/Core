import type { NodeDefinition, PortSpec } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { EventData } from './protocol'

/*
 * Logic graph nodes for analytics: track an event, and in the browser ask or set the player's consent. Registered
 * on both sides so one graph runs anywhere: the server tracks too, but has no player to ask, so there Set Consent
 * does nothing and Is Tracking is false.
 */

/** How many properties Track Event sends. Graph nodes have fixed ports, so a few slots, each skipped when unnamed */
export const PROPERTY_SLOTS = 3

/** What the side registering the nodes does for them */
export interface AnalyticsNodeSide {
  track(name: string, data?: EventData): void
  /** Unset on the server, which has no player to ask */
  setConsent?(granted: boolean): void
  isTracking?(): boolean
}

type Register = (definition: Omit<NodeDefinition, 'plugin'>) => string

const LOGIC: NodeDefinition['kinds'] = ['logic']
const CATEGORY = 'Analytics'
const exec: PortSpec = { type: 'exec', label: '' }

/** A graph value as event data, which holds no vectors: those go as `x,y,z` */
function dataValue(value: GraphValue): string | number | boolean {
  return Array.isArray(value)
    ? value.join(',')
    : value
}

/** The event data of Track Event's named property slots, or undefined when none are named */
export function slotData(values: Record<string, GraphValue>, inputs: Record<string, GraphValue>): EventData | undefined {
  let data: EventData | undefined
  for (let slot = 1; slot <= PROPERTY_SLOTS; slot++) {
    const key = String(values[`key${slot}`] ?? '').trim()
    if (key)
      (data ??= {})[key] = dataValue(inputs[`value${slot}`] ?? '')
  }
  return data
}

export function analyticsNodes(side: AnalyticsNodeSide): Omit<NodeDefinition, 'plugin'>[] {
  const settings: Record<string, PortSpec> = {}
  const inputs: Record<string, PortSpec> = {
    run: exec,
    name: { type: 'string', label: 'Event', default: '' },
  }
  for (let slot = 1; slot <= PROPERTY_SLOTS; slot++) {
    settings[`key${slot}`] = { type: 'string', label: `Key ${slot}`, default: '' }
    inputs[`value${slot}`] = { type: 'any', label: `Value ${slot}`, default: '' }
  }

  return [
    {
      type: 'track',
      label: 'Track Event',
      category: CATEGORY,
      description: `Send an analytics event, e.g. level_complete, with up to ${PROPERTY_SLOTS} properties: name a key to send its value. Never send who the player is`,
      kinds: LOGIC,
      settings,
      inputs,
      outputs: { then: exec },
      run: (values, context) => {
        const name = String(values.name ?? '').trim()
        if (!name) {
          context.log('Track Event: no event name')
          return
        }
        try {
          side.track(name, slotData(context.values, values))
        }
        catch (err) {
          context.log(`Track Event: ${(err as Error)?.message ?? err}`)
        }
      },
    },
    {
      type: 'consent',
      label: 'Set Consent',
      category: CATEGORY,
      description: 'Record whether the player agreed to be tracked, e.g. from a cookie banner. Kept in the browser. Client only',
      kinds: LOGIC,
      inputs: {
        run: exec,
        granted: { type: 'bool', label: 'Granted', default: true },
      },
      outputs: { then: exec },
      run: (values) => {
        side.setConsent?.(!!values.granted)
      },
    },
    {
      type: 'tracking',
      label: 'Is Tracking',
      category: CATEGORY,
      description: 'Whether analytics are sent now: the player hasn\'t declined, and agreed if the game asks first. False on the server',
      kinds: LOGIC,
      inputs: {},
      outputs: {
        tracking: { type: 'bool', label: 'Tracking' },
      },
      eval: () => ({ tracking: side.isTracking?.() ?? false }),
    },
  ]
}

/** Add the nodes through the plugin context's `registerNode`, which cores before 0.0.28 lack */
export function registerAnalyticsNodes(ctx: { registerNode?: Register }, side: AnalyticsNodeSide): void {
  if (typeof ctx.registerNode !== 'function')
    return
  for (const definition of analyticsNodes(side))
    ctx.registerNode(definition)
}
