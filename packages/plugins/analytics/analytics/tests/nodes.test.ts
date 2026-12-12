// @vitest-environment jsdom
import type { NodeDefinition, NodeRunContext } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import { describe, expect, it, vi } from 'vitest'
import { analyticsNodes, registerAnalyticsNodes, slotData } from '../src/nodes'

type Node = Omit<NodeDefinition, 'plugin'>

function node(nodes: Node[], type: string): Node {
  return nodes.find(definition => definition.type === type)!
}

/** Run a step as the graph runtime would: `values` are the node's settings, `inputs` what arrives at its ports */
function run(definition: Node, inputs: Record<string, GraphValue>, values: Record<string, GraphValue> = {}) {
  const log = vi.fn()
  definition.run!(inputs, { values, log } as unknown as NodeRunContext)
  return log
}

describe('the analytics graph nodes', () => {
  it('track an event with the properties whose keys are named', () => {
    const track = vi.fn()
    run(node(analyticsNodes({ track }), 'track'), {
      name: ' level_complete ',
      value1: 3,
      value2: [1, 2.5, 0],
      value3: 'ignored',
    }, { key1: 'level', key2: 'at', key3: ' ' })
    expect(track).toHaveBeenCalledWith('level_complete', { level: 3, at: '1,2.5,0' })
  })

  it('track no data when no key is named', () => {
    expect(slotData({}, { value1: 1 })).toBeUndefined()
  })

  it('log rather than throw on a missing or refused event name', () => {
    const track = vi.fn(() => {
      throw new TypeError('An event name is 1 to 100 characters')
    })
    const definition = node(analyticsNodes({ track }), 'track')
    expect(run(definition, { name: '' })).toHaveBeenCalledWith('Track Event: no event name')
    expect(run(definition, {
      name: 'x'.repeat(500),
    })).toHaveBeenCalledWith('Track Event: An event name is 1 to 100 characters')
  })

  it('do nothing for consent on a side without a player', () => {
    const nodes = analyticsNodes({
      track: vi.fn(),
    })
    expect(() => run(node(nodes, 'consent'), { granted: true })).not.toThrow()
    expect(node(nodes, 'tracking').eval!({}, {} as never)).toEqual({ tracking: false })
  })

  it('skip registering on a core without registerNode', () => {
    expect(() => registerAnalyticsNodes({}, {
      track: vi.fn(),
    })).not.toThrow()
  })

  it('are registered by the client, and drive its consent', async () => {
    vi.resetModules()
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('mavonengine.analytics.client')]
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    const client = await import('../src/client')
    const registered: Node[] = []
    client.default.setup!({
      options: { autoTrack: false, requireConsent: true },
      registerNode: (definition: Node) => {
        registered.push(definition)
        return `@mavonengine/analytics:${definition.type}`
      },
    } as unknown as ClientPluginContext)

    expect(registered.map(definition => definition.type)).toEqual(['track', 'consent', 'tracking'])
    const tracking = () => node(registered, 'tracking').eval!({}, {} as never).tracking
    expect(tracking()).toBe(false)
    run(node(registered, 'consent'), { granted: true })
    expect(client.consent()).toBe('granted')
    expect(tracking()).toBe(true)
    vi.unstubAllGlobals()
  })
})
