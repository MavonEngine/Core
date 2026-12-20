// @vitest-environment jsdom

import type { NodeDefinition, NodeEvalContext, NodeRunContext } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { Mock } from 'vitest'
import { currentAccount } from '@mavonengine/auth/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, { completeLogin } from '../src/client'
import { oauthNodes, registerOAuthNodes } from '../src/nodes'

type Node = Omit<NodeDefinition, 'plugin'>

const PKG = '@mavonengine/oauth'
const ada = { id: 'acc-1', name: 'Ada' }
const session = { token: 'tok-1', account: ada, expiresAt: '2027-01-15T00:00:00.000Z' }

let fetchMock: Mock<(url: string, init: { headers: Record<string, string>, body: string }) => Promise<Response>>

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
  const error = () => nodes.get('error')!.eval!({}, {} as NodeEvalContext)
  return { nodes, triggerGraphEvent, error }
}

function run(definition: Node, values: Record<string, GraphValue> = {}, event: Record<string, unknown> = {}) {
  const log = vi.fn()
  const result = definition.run!({}, { values, event, log } as unknown as NodeRunContext)
  return { log, result }
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/')
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the oauth graph nodes', () => {
  it('are registered on both sides, with the event named after the plugin', () => {
    const { nodes } = setUp()

    expect([
      ...nodes.keys(),
    ]).toEqual(['login', 'onFailed', 'error'])
    expect(nodes.get('onFailed')!.trigger).toBe(`${PKG}:failed`)
    expect(oauthNodes(PKG, {}).map(node => node.type)).toEqual([
      ...nodes.keys(),
    ])
    expect(() => registerOAuthNodes({ package: PKG }, {})).not.toThrow()
    // On the server they do nothing
    expect(() => run(oauthNodes(PKG, {})[0], { provider: 'google' })).not.toThrow()
    expect(oauthNodes(PKG, {})[2].eval!({}, {} as NodeEvalContext)).toEqual({ failed: false, code: '', message: '' })
  })

  it('start a login with the provider the node names', async () => {
    const { nodes, triggerGraphEvent } = setUp()
    // Where the login would take the browser: the same page, so jsdom has nowhere to go
    fetchMock.mockResolvedValue(Response.json({ url: '#provider' }))

    run(nodes.get('login')!, { provider: ' facebook ', link: true })

    await vi.waitFor(() => expect(location.hash).toBe('#provider'))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/auth/oauth/facebook/start')
    expect(JSON.parse(init.body)).toEqual({ returnTo: '/', link: true })
    expect(triggerGraphEvent).not.toHaveBeenCalled()

    expect(run(nodes.get('login')!, { provider: '' }).log).toHaveBeenCalledWith('Log In With: no provider')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fire On Login Failed when a login can\'t be started, and keep why', async () => {
    const { nodes, triggerGraphEvent, error } = setUp()
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Logging in is unavailable: the server has no accounts' }, { status: 503 }))

    run(nodes.get('login')!, { provider: 'google' })

    const failure = { code: 'unavailable', message: 'Logging in is unavailable: the server has no accounts' }
    await vi.waitFor(() => expect(triggerGraphEvent).toHaveBeenCalledWith('failed', failure))
    expect(error()).toEqual({ failed: true, ...failure })
    expect(run(nodes.get('onFailed')!, {}, failure).result).toEqual({ outputs: failure })

    // The next try starts clean
    fetchMock.mockResolvedValueOnce(Response.json({ url: '#again' }))
    run(nodes.get('login')!, { provider: 'google' })
    expect(error().failed).toBe(false)
    await vi.waitFor(() => expect(location.hash).toBe('#again'))
  })

  it('finish the login the browser is back from without a call from the game', async () => {
    history.replaceState(null, '', '/play?oauth=google')
    fetchMock.mockResolvedValueOnce(Response.json(session))

    const { error } = setUp()

    await vi.waitFor(() => expect(currentAccount()).toEqual(ada))
    expect(location.search).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error().failed).toBe(false)
    // A game that does call gets that login, once, and the server is asked once
    expect(await completeLogin()).toEqual(ada)
    expect(await completeLogin()).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keep why the login the browser is back from didn\'t work, for a graph to read on start', async () => {
    history.replaceState(null, '', '/?oauth_error=linked')

    const { error, triggerGraphEvent } = setUp()

    expect(error()).toEqual({ failed: true, code: 'linked', message: 'That login already belongs to another account' })
    // No graph runs yet that an event could reach
    expect(triggerGraphEvent).not.toHaveBeenCalled()
    await expect(completeLogin()).rejects.toMatchObject({ code: 'linked' })
    expect(await completeLogin()).toBeUndefined()
    expect(error().failed).toBe(true)
  })

  it('keep a session that was fetched already as a failure too', async () => {
    history.replaceState(null, '', '/?oauth=google')
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'No login is waiting' }, { status: 404 }))

    const { error } = setUp()

    await vi.waitFor(() => expect(error()).toEqual({ failed: true, code: 'expired', message: 'No login is waiting' }))
  })
})
