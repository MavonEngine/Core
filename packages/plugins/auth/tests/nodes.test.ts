// @vitest-environment jsdom

import type { NodeDefinition, NodeEvalContext, NodeRunContext } from '@mavonengine/core/Graph/NodeRegistry'
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, { adoptSession, changeEmail, logout } from '../src/client'
import { authNodes, registerAuthNodes } from '../src/nodes'

type Node = Omit<NodeDefinition, 'plugin'>

const PKG = '@mavonengine/auth'
const ada = { id: 'acc-1', name: 'Ada' }
const session = { token: 'tok-1', account: ada, expiresAt: '2027-01-15T00:00:00.000Z' }
const guest = { id: 'acc-9', name: 'Guest-4821', guest: true as const }

let fetchMock: ReturnType<typeof vi.fn>

/** The plugin set up in a game: the nodes it registered, and the graph events it fired */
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

function run(definition: Node, event: Record<string, unknown> = {}) {
  const log = vi.fn()
  const result = definition.run!({}, { values: {}, event, log } as unknown as NodeRunContext)
  return { log, result }
}

beforeEach(() => {
  localStorage.clear()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  // Stops the last setup from firing events into the next test
  plugin.setup({ options: {} } as never)
  vi.unstubAllGlobals()
})

describe('the auth graph nodes', () => {
  it('are registered on both sides, with events named after the plugin', () => {
    const { nodes } = setUp()

    expect([
      ...nodes.keys(),
    ]).toEqual([
      'account',
      'onLogin',
      'onLogout',
      'logout',
      'guest',
      'onConnected',
      'onDisconnected',
    ])
    expect(nodes.get('onLogin')!.trigger).toBe(`${PKG}:login`)
    expect(nodes.get('onConnected')!.trigger).toBe(`${PKG}:connected`)
    // The server has nobody logged in, and a core without registerNode gets none
    expect(authNodes(PKG, {}).map(node => node.type)).toEqual([
      ...nodes.keys(),
    ])
    expect(() => registerAuthNodes({ package: PKG }, {})).not.toThrow()
  })

  it('tell who is logged in, without the email', () => {
    const { nodes } = setUp()
    const account = () => nodes.get('account')!.eval!({}, {} as NodeEvalContext)

    expect(account()).toEqual({
      loggedIn: false,
      id: '',
      name: '',
      guest: false,
    })

    adoptSession({
      ...session,
      account: { ...guest, email: 'ada@example.com' },
    })
    expect(account()).toEqual({
      loggedIn: true,
      id: 'acc-9',
      name: 'Guest-4821',
      guest: true,
    })

    expect(authNodes(PKG, {}).find(node => node.type === 'account')!.eval!({}, {} as NodeEvalContext).loggedIn).toBe(false)
  })

  it('fire On Login when the account changes, and On Logout with the account it was', async () => {
    const { triggerGraphEvent } = setUp()

    adoptSession({ ...session, account: guest })
    expect(triggerGraphEvent).toHaveBeenLastCalledWith('login', { id: 'acc-9', name: 'Guest-4821', guest: true })

    // The guest registered: the same account, a full one now
    adoptSession({
      ...session,
      account: { id: 'acc-9', name: 'Ada' },
    })
    expect(triggerGraphEvent).toHaveBeenLastCalledWith('login', { id: 'acc-9', name: 'Ada', guest: false })
    expect(triggerGraphEvent).toHaveBeenCalledTimes(2)

    // Only what is known of the account changed
    fetchMock.mockResolvedValueOnce(Response.json({
      account: {
        id: 'acc-9',
        name: 'Ada',
        email: 'ada@example.com',
        emailVerified: false,
      },
    }))
    await changeEmail('ada@example.com')
    expect(triggerGraphEvent).toHaveBeenCalledTimes(2)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await logout()
    expect(triggerGraphEvent).toHaveBeenLastCalledWith('logout', { id: 'acc-9', name: 'Ada', guest: false })
    expect(triggerGraphEvent).toHaveBeenCalledTimes(3)
  })

  it('fire nothing for a session kept from an earlier visit, nor after another setup', () => {
    adoptSession(session)
    const first = setUp()
    const second = setUp()

    adoptSession({ ...session, token: 'tok-2' })
    expect(second.triggerGraphEvent).not.toHaveBeenCalled()

    adoptSession({ ...session, account: guest })
    expect(first.triggerGraphEvent).not.toHaveBeenCalled()
    expect(second.triggerGraphEvent).toHaveBeenCalledTimes(1)
  })

  it('work on a core that has no events for plugins', () => {
    plugin.setup({
      package: PKG,
      options: {},
      registerNode: () => '',
    } as unknown as ClientPluginContext)

    expect(() => adoptSession(session)).not.toThrow()
  })

  it('give an event\'s account to the graph', () => {
    const { nodes } = setUp()

    expect(run(nodes.get('onLogin')!, { id: 'acc-1', name: 'Ada', guest: false }).result)
      .toEqual({
        outputs: { id: 'acc-1', name: 'Ada', guest: false },
      })
    expect(run(nodes.get('onDisconnected')!, {}).result).toEqual({
      outputs: { id: '', name: '', guest: false },
    })
  })

  it('log out, and play as a guest unless the player is logged in', async () => {
    const { nodes, triggerGraphEvent } = setUp()

    fetchMock.mockResolvedValueOnce(Response.json({ ...session, account: guest }, { status: 201 }))
    run(nodes.get('guest')!)
    await vi.waitFor(() => expect(triggerGraphEvent).toHaveBeenCalledWith('login', expect.objectContaining({ guest: true })))
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/guest')

    run(nodes.get('guest')!)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    run(nodes.get('logout')!)
    await vi.waitFor(() => expect(triggerGraphEvent).toHaveBeenLastCalledWith('logout', expect.objectContaining({ id: 'acc-9' })))
  })

  it('log why the player can\'t play as a guest', async () => {
    const { nodes } = setUp()
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'This server takes no guests' }, { status: 403 }))

    const { log } = run(nodes.get('guest')!)

    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Play as Guest: This server takes no guests'))
  })
})
