// @vitest-environment jsdom

import type { NodeDefinition, NodeEvalContext, NodeRunContext } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { SubscriptionInfo } from '../src/protocol'
import { STORAGE_KEY } from '@mavonengine/auth/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin from '../src/client'
import { registerStripeNodes, stripeNodes } from '../src/nodes'

type Node = Omit<NodeDefinition, 'plugin'>

const PKG = '@mavonengine/stripe'
const pro: SubscriptionInfo = {
  id: 'sub_1',
  plan: 'pro',
  status: 'active',
  active: true,
  cancelAtPeriodEnd: true,
  currentPeriodEnd: null,
}

function byType(nodes: Node[]): Map<string, Node> {
  return new Map(nodes.map(node => [node.type, node]))
}

function run(definition: Node, values: Record<string, GraphValue> = {}, event: Record<string, unknown> = {}) {
  return definition.run!({}, {
    values,
    event,
    log: vi.fn(),
  } as unknown as NodeRunContext)
}

function evaluate(definition: Node, inputs: Record<string, GraphValue> = {}, values: Record<string, GraphValue> = {}) {
  return definition.eval!(inputs, { values } as unknown as NodeEvalContext)
}

describe('the stripe graph nodes', () => {
  it('are named after the plugin, with an event node for everything that happens', () => {
    const nodes = byType(stripeNodes(PKG, {
      subscriptions: () => [],
    }))

    expect([
      ...nodes.keys(),
    ]).toEqual([
      'on.started',
      'on.ended',
      'on.updated',
      'on.paid',
      'on.paymentFailed',
      'subscribe',
      'manage',
      'is',
      'onFailed',
    ])
    expect(nodes.get('on.paid')!.trigger).toBe(`${PKG}:paid`)
    expect(nodes.get('onFailed')!.trigger).toBe(`${PKG}:failed`)
  })

  it('pass on what an event tells', () => {
    const nodes = byType(stripeNodes(PKG, {
      subscriptions: () => [],
    }))

    expect(run(nodes.get('on.started')!, {}, { player: 'acc-1', plan: 'pro', status: 'active' })).toEqual({
      outputs: { player: 'acc-1', plan: 'pro', status: 'active' },
    })
    expect(run(nodes.get('onFailed')!, {}, { code: 'guest', message: 'Register to subscribe' })).toEqual({
      outputs: { code: 'guest', message: 'Register to subscribe' },
    })
  })

  it('say whether a player is subscribed, to a plan or to any', () => {
    const subscriptions = vi.fn((player: string) => player === 'acc-1'
      ? [pro]
      : [])
    const is = byType(stripeNodes(PKG, { subscriptions })).get('is')!

    expect(evaluate(is, { player: 'acc-1' })).toEqual({ subscribed: true, plan: 'pro', ending: true })
    expect(evaluate(is, { player: 'acc-1' }, { plan: 'pro' })).toMatchObject({ subscribed: true })
    expect(evaluate(is, { player: 'acc-1' }, { plan: 'plus' })).toEqual({ subscribed: false, plan: '', ending: false })
    expect(evaluate(is, { player: 'acc-2' })).toMatchObject({ subscribed: false })
  })

  it('do nothing on the server, where nobody can be sent to Stripe', () => {
    const nodes = byType(stripeNodes(PKG, {
      subscriptions: () => [],
    }))

    expect(() => run(nodes.get('subscribe')!, { plan: 'pro' })).not.toThrow()
    expect(() => run(nodes.get('manage')!)).not.toThrow()
  })

  it('aren\'t registered on a core without nodes for plugins', () => {
    expect(() => registerStripeNodes({ package: PKG }, {
      subscriptions: () => [],
    })).not.toThrow()
  })
})

describe('the nodes in the browser', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  function setUp() {
    const nodes = new Map<string, Node>()
    const triggerGraphEvent = vi.fn()
    plugin.setup({
      package: PKG,
      options: {},
      registerNode: (definition: Node) => {
        nodes.set(definition.type, definition)
        return `${PKG}:${definition.type}`
      },
      triggerGraphEvent,
    } as unknown as ClientPluginContext)
    return { nodes, triggerGraphEvent }
  }

  beforeEach(() => {
    localStorage.clear()
    history.replaceState(null, '', '/shop')
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('subscribe asks the server for a Checkout of the plan set on it', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      token: 'tok-1',
      account: { id: 'acc-1', name: 'Ada' },
    }))
    fetchMock.mockResolvedValueOnce(Response.json({ subscriptions: [] }))
    const { nodes, triggerGraphEvent } = setUp()
    // Where jsdom can't go: leaving the page fails, which is the node's to report
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'You are subscribed already', code: 'alreadySubscribed' }, { status: 409 }))

    run(nodes.get('subscribe')!, { plan: 'pro' })

    await vi.waitFor(() => expect(triggerGraphEvent).toHaveBeenCalledWith('failed', { code: 'alreadySubscribed', message: 'You are subscribed already' }))
    expect(fetchMock.mock.calls[1][0]).toBe('/api/stripe/checkout')
    expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify({ plan: 'pro', returnTo: '/shop' }))
  })

  it('manage reports a player who never went to pay', async () => {
    const { nodes, triggerGraphEvent } = setUp()
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'There is nothing to manage yet. Subscribe first', code: 'noCustomer' }, { status: 404 }))

    run(nodes.get('manage')!)

    await vi.waitFor(() => expect(triggerGraphEvent).toHaveBeenCalledWith('failed', expect.objectContaining({ code: 'noCustomer' })))
  })

  it('is subscribed reads what the server said of the player itself', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      token: 'tok-1',
      account: { id: 'acc-1', name: 'Ada' },
    }))
    fetchMock.mockResolvedValueOnce(Response.json({
      subscriptions: [pro],
    }))
    const { nodes } = setUp()

    await vi.waitFor(() => expect(evaluate(nodes.get('is')!)).toMatchObject({ subscribed: true, plan: 'pro' }))
  })
})
