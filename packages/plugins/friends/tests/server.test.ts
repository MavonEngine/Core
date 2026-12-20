import type { ServerChannel } from '@geckos.io/server'
import type { LoadedPlugin, ServerPlugin } from '@mavonengine/core/Plugins/types'
import type GameObject from '@mavonengine/core/World/GameObject'
import type { ActionResult, FriendEntry, FriendsServerEvent, ListMessage, UpdateMessage } from '../src/server'
import { clearNodes, getNode } from '@mavonengine/core/Graph/NodeRegistry'
import Server from '@mavonengine/core/Networking/Server/Server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import winston from 'winston'
import plugin, { ACTION_MESSAGE, friends, LIST_MESSAGE, LIST_PAGE, parseOptions, RESULT_MESSAGE, UPDATE_MESSAGE } from '../src/server'
import { memoryDb } from './memoryDb'

vi.mock('@geckos.io/server', () => ({
  default: vi.fn(() => ({
    onConnection: vi.fn(),
    connectionsManager: {
      connections: new Map(),
    },
    emit: vi.fn(),
    listen: vi.fn(),
  })),
}))

class TestServer extends Server<GameObject> {
  getStateSyncDistance(): number {
    return 0
  }

  protected onCommand(): void {}

  protected onConnection(_channel: ServerChannel): GameObject {
    throw new Error('not used')
  }
}

const servers: TestServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop()))
  clearNodes()
})

/** Let what the server started on a connection or a message finish */
async function settle() {
  for (let i = 0; i < 20; i++)
    await new Promise(resolve => setImmediate(resolve))
}

async function start({ database = true, options = {} as Record<string, unknown> } = {}) {
  const db = database
    ? memoryDb()
    : undefined
  const logger = winston.createLogger({ transports: [], silent: true })
  const loaded: LoadedPlugin<ServerPlugin>[] = [
    { package: '@mavonengine/friends', options, plugin },
  ]
  if (db) {
    loaded.push({
      package: '@mavonengine/sqlite',
      options: {},
      plugin: {
        database: () => db,
      },
    })
  }

  const server = new TestServer(logger, undefined, { stopOnSignals: false, plugins: loaded })
  vi.spyOn(server.http, 'start').mockImplementation(() => {})
  servers.push(server)
  await server.start()

  let requests = 0
  const connect = async (id: string, identity: Record<string, unknown> = {}) => {
    const handlers = new Map<string, (data: unknown) => void>()
    const emit = vi.fn<(event: string, body?: unknown) => void>()
    const sent = (event: string) => emit.mock.calls.filter(([name]) => name === event).map(([, body]) => body)
    const channel = {
      id: `ch-${Math.random()}`,
      userData: { id, name: id[0].toUpperCase() + id.slice(1), ...identity },
      emit,
      on: vi.fn((event: string, callback: (data: unknown) => void) => void handlers.set(event, callback)),
      /** Ask for an action as this player's game would, and get the server's answer */
      async act(action: string, target: { id?: string, name?: string }) {
        const requestId = `r${++requests}`
        handlers.get(ACTION_MESSAGE)?.({ requestId, action, ...target })
        await settle()
        return (sent(RESULT_MESSAGE) as ActionResult[]).find(result => result.requestId === requestId)
      },
      raw: (data: unknown) => handlers.get(ACTION_MESSAGE)?.(data),
      lists: () => sent(LIST_MESSAGE) as ListMessage[],
      updates: () => sent(UPDATE_MESSAGE) as UpdateMessage[],
      disconnect: async () => {
        server.plugins!.run('onDisconnect', channel as unknown as ServerChannel)
        await settle()
      },
    }
    server.plugins!.run('onConnection', channel as unknown as ServerChannel, {} as GameObject)
    await settle()
    return channel
  }

  return {
    server,
    db,
    connect,
    api: friends(server)!,
  }
}

function relations(entries: FriendEntry[]) {
  return Object.fromEntries(entries.map(entry => [entry.id, entry.relation]))
}

describe('friend requests', () => {
  it('asks by name, tells who was asked, and makes friends of both once accepted', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')
    expect(ada.lists()).toEqual([
      { entries: [], first: true, last: true },
    ])

    const asked = await ada.act('request', { name: 'BOB' })
    expect(asked).toMatchObject({
      ok: true,
      entry: {
        id: 'bob',
        name: 'Bob',
        relation: 'outgoing',
        online: false,
      },
    })
    expect(bob.updates()).toEqual([
      {
        id: 'ada',
        name: 'Ada',
        event: 'request',
        entry: expect.objectContaining({ relation: 'incoming', online: false }),
      },
    ])
    expect(await api.areFriends('ada', 'bob')).toBe(false)

    expect(await bob.act('accept', { id: 'ada' })).toMatchObject({
      ok: true,
      entry: { relation: 'friend', online: true },
    })
    expect(ada.updates().at(-1)).toMatchObject({
      id: 'bob',
      event: 'added',
      entry: { relation: 'friend', online: true },
    })
    expect(await api.areFriends('ada', 'bob')).toBe(true)
    expect(await api.areFriends('bob', 'ada')).toBe(true)
    expect(await api.friendsOf('ada')).toEqual(['bob'])
  })

  it('accepts when both ask each other', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')
    await ada.act('request', { id: 'bob' })
    expect(await bob.act('request', { id: 'ada' })).toMatchObject({
      ok: true,
      entry: { relation: 'friend' },
    })
    expect(relations(await api.list('ada'))).toEqual({ bob: 'friend' })
  })

  it('declines and cancels without a word to the other but the entry going', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')

    await ada.act('request', { id: 'bob' })
    expect(await bob.act('decline', { id: 'ada' })).toMatchObject({ ok: true, entry: null })
    expect(ada.updates().at(-1)).toEqual({ id: 'bob', name: 'Bob', entry: null })

    await ada.act('request', { id: 'bob' })
    expect(await ada.act('cancel', { id: 'bob' })).toMatchObject({ ok: true })
    expect(bob.updates().at(-1)).toEqual({ id: 'ada', name: 'Ada', entry: null })
    expect(await api.list('bob')).toEqual([])
    expect(await bob.act('accept', { id: 'ada' })).toMatchObject({
      ok: false,
      error: 'no-request',
      message: expect.any(String),
    })
  })

  it('says why a request can\'t be made', async () => {
    const { connect } = await start()
    const ada = await connect('ada')
    await connect('bob')
    await connect('bobby', { name: 'Twin' })
    await connect('bobbie', { name: 'twin' })

    expect(await ada.act('request', { name: 'Ada' })).toMatchObject({ ok: false, error: 'self' })
    expect(await ada.act('request', { name: 'nobody' })).toMatchObject({ ok: false, error: 'not-found' })
    expect(await ada.act('request', { id: 'never-seen' })).toMatchObject({ ok: false, error: 'not-found' })
    expect(await ada.act('request', { name: 'twin' })).toMatchObject({ ok: false, error: 'ambiguous' })
    expect(await ada.act('request', {})).toMatchObject({ ok: false, error: 'invalid' })
    expect(await ada.act('befriend', { id: 'bob' })).toMatchObject({ ok: false, error: 'invalid' })
    await ada.act('request', { id: 'bob' })
    expect(await ada.act('request', { id: 'bob' })).toMatchObject({ ok: false, error: 'already-requested' })

    // No request id, nothing to answer
    const before = ada.emit.mock.calls.length
    ada.raw({ action: 'request', id: 'bob' })
    ada.raw(null)
    await settle()
    expect(ada.emit.mock.calls.length).toBe(before)
  })

  it('keeps to the limits', async () => {
    const { connect, api } = await start({
      options: { maxFriends: 1, maxRequests: 1 },
    })
    const ada = await connect('ada')
    await connect('bob')
    await connect('cy')
    const dee = await connect('dee')

    await ada.act('request', { id: 'bob' })
    expect(await ada.act('request', { id: 'cy' })).toMatchObject({ ok: false, error: 'limit' })
    // Bob's inbox is full, which isn't told apart from not wanting requests
    expect(await dee.act('request', { id: 'bob' })).toMatchObject({ ok: false, error: 'unavailable' })

    await api.accept('bob', 'ada')
    await api.request('cy', 'ada')
    expect(await ada.act('accept', { id: 'cy' })).toMatchObject({ ok: false, error: 'limit' })
  })

  it('limits how fast a player asks', async () => {
    const { connect } = await start({
      options: {
        rateLimit: { actions: 2, perSeconds: 60 },
      },
    })
    const ada = await connect('ada')
    await connect('bob')
    await ada.act('request', { id: 'bob' })
    await ada.act('cancel', { id: 'bob' })
    expect(await ada.act('request', { id: 'bob' })).toMatchObject({ ok: false, error: 'rate-limited' })
  })
})

describe('removing and blocking', () => {
  it('ends a friendship for both', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')
    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')

    expect(await ada.act('remove', { id: 'bob' })).toMatchObject({ ok: true, entry: null })
    expect(bob.updates().at(-1)).toEqual({
      id: 'ada',
      name: 'Ada',
      entry: null,
      event: 'removed',
    })
    expect(await api.areFriends('bob', 'ada')).toBe(false)
    expect(await ada.act('remove', { id: 'bob' })).toMatchObject({ ok: false, error: 'not-friends' })
  })

  it('blocks: the friendship ends, requests are refused, and who is blocked isn\'t told', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')
    const cy = await connect('cy')
    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')

    expect(await ada.act('block', { name: 'bob' })).toMatchObject({
      ok: true,
      entry: { relation: 'blocked', online: false },
    })
    expect(bob.updates().at(-1)).toEqual({
      id: 'ada',
      name: 'Ada',
      entry: null,
      event: 'removed',
    })
    expect(await api.hasBlocked('ada', 'bob')).toBe(true)
    expect(await api.hasBlocked('bob', 'ada')).toBe(false)
    expect(await bob.act('request', { id: 'ada' })).toMatchObject({ ok: false, error: 'unavailable' })
    expect(await ada.act('request', { id: 'bob' })).toMatchObject({ ok: false, error: 'blocked' })

    // Blocking someone who is nothing to you tells them nothing
    const told = cy.updates().length
    await ada.act('block', { id: 'cy' })
    expect(cy.updates().length).toBe(told)
    expect(await api.list('cy')).toEqual([])

    expect(await ada.act('unblock', { id: 'bob' })).toMatchObject({ ok: true, entry: null })
    expect(await ada.act('unblock', { id: 'bob' })).toMatchObject({ ok: false, error: 'not-blocked' })
    expect(await bob.act('request', { id: 'ada' })).toMatchObject({ ok: true })
  })

  it('drops a waiting request from a player who gets blocked', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    const bob = await connect('bob')
    await bob.act('request', { id: 'ada' })
    await ada.act('block', { id: 'bob' })
    expect(relations(await api.list('ada'))).toEqual({ bob: 'blocked' })
    expect(await api.list('bob')).toEqual([])
    expect(bob.updates().at(-1)).toEqual({ id: 'ada', name: 'Ada', entry: null })
  })
})

describe('who is here', () => {
  it('sends the list on connecting, and tells friends who comes and goes', async () => {
    const { connect, api } = await start()
    await (await connect('bob')).disconnect()
    const ada = await connect('ada')
    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')
    expect(ada.updates().at(-1)).toMatchObject({
      event: 'added',
      entry: { online: false },
    })
    expect(api.isOnline('bob')).toBe(false)

    const bob = await connect('bob')
    expect(bob.lists()).toEqual([
      {
        entries: [
          expect.objectContaining({
            id: 'ada',
            name: 'Ada',
            relation: 'friend',
            online: true,
          }),
        ],
        first: true,
        last: true,
      },
    ])
    expect(ada.updates().at(-1)).toMatchObject({
      id: 'bob',
      event: 'online',
      entry: { online: true },
    })
    expect(api.isOnline('bob')).toBe(true)

    // A second game of the same account is no news, and the first one leaving neither
    const second = await connect('bob')
    const told = ada.updates().length
    await bob.disconnect()
    expect(ada.updates().length).toBe(told)

    await second.disconnect()
    expect(ada.updates().at(-1)).toMatchObject({
      id: 'bob',
      event: 'offline',
      entry: { online: false },
    })
    expect((await api.list('ada'))[0].online).toBe(false)
  })

  it('tells nobody with presence off', async () => {
    const { connect, api } = await start({
      options: { presence: false },
    })
    const ada = await connect('ada')
    await (await connect('bob')).disconnect()
    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')
    const told = ada.updates().length
    const bob = await connect('bob')
    expect(ada.updates().length).toBe(told)
    expect(bob.lists()[0].entries[0].online).toBe(false)
  })

  it('sends a long list in parts', async () => {
    const { connect, api } = await start()
    const count = LIST_PAGE + 5
    for (let i = 0; i < count; i++) {
      await (await connect(`p${i}`)).disconnect()
      await api.request(`p${i}`, 'ada')
    }
    // No more than the 50 requests a player may have waiting
    expect(await api.list('ada')).toHaveLength(50)

    for (let i = 0; i < 50; i++)
      await api.accept('ada', `p${i}`)
    for (let i = 50; i < count; i++)
      await api.request(`p${i}`, 'ada')
    const ada = await connect('ada')
    const lists = ada.lists()
    expect(lists.map(list => [list.entries.length, list.first, list.last])).toEqual([
      [LIST_PAGE, true, false],
      [5, false, true],
    ])
  })
})

describe('guests and missing parts', () => {
  it('keeps guests out unless they are let in', async () => {
    const { connect } = await start()
    const ada = await connect('ada')
    const guest = await connect('g1', { name: 'Guest', guest: true })
    expect(await guest.act('request', { id: 'ada' })).toMatchObject({ ok: false, error: 'guest' })
    expect(await ada.act('request', { id: 'g1' })).toMatchObject({ ok: false, error: 'unavailable' })

    const open = await start({
      options: { guests: true },
    })
    await open.connect('ada')
    const welcome = await open.connect('g1', { guest: true })
    expect(await welcome.act('request', { id: 'ada' })).toMatchObject({ ok: true })
  })

  it('answers that nothing is kept without a database', async () => {
    const { connect, api } = await start({ database: false })
    const ada = await connect('ada')
    expect(await ada.act('request', { name: 'bob' })).toMatchObject({ ok: false, error: 'no-database' })
    expect(await api.request('ada', 'bob')).toEqual({ ok: false, error: 'no-database' })
    expect(await api.list('ada')).toEqual([])
    expect(await api.areFriends('ada', 'bob')).toBe(false)
  })

  it('ignores connections without an identity', async () => {
    const { server } = await start()
    const channel = {
      id: 'anon',
      userData: undefined,
      emit: vi.fn(),
      on: vi.fn(),
    }
    server.plugins!.run('onConnection', channel as unknown as ServerChannel, {} as GameObject)
    server.plugins!.run('onDisconnect', channel as unknown as ServerChannel)
    await settle()
    expect(channel.on).not.toHaveBeenCalled()
  })
})

describe('the api for the game', () => {
  it('tells listeners what happens, also to players who aren\'t connected', async () => {
    const { connect, api } = await start()
    await (await connect('bob')).disconnect()
    await connect('ada')
    const events: FriendsServerEvent[] = []
    const stop = api.on(event => events.push(event))
    api.on(() => {
      throw new Error('a listener of the game that fails')
    })

    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')
    expect(events).toHaveLength(3)
    expect(events).toEqual(expect.arrayContaining([
      {
        type: 'request',
        account: 'bob',
        friend: { id: 'ada', name: 'Ada' },
      },
      {
        type: 'added',
        account: 'bob',
        friend: { id: 'ada', name: 'Ada' },
      },
      {
        type: 'added',
        account: 'ada',
        friend: { id: 'bob', name: 'Bob' },
      },
    ]))

    stop()
    await api.remove('ada', 'bob')
    expect(events).toHaveLength(3)
  })

  it('finds players by name and forgets an account', async () => {
    const { connect, api } = await start()
    const ada = await connect('ada')
    await connect('bob')
    expect(await api.find('ADA')).toMatchObject({ id: 'ada', name: 'Ada', guest: false })
    expect(await api.find('nobody')).toBeUndefined()

    await api.request('ada', 'bob')
    await api.accept('bob', 'ada')
    await api.forget('bob')
    expect(ada.updates().at(-1)).toEqual({
      id: 'bob',
      name: 'Bob',
      entry: null,
      event: 'removed',
    })
    expect(await api.list('ada')).toEqual([])
    expect(await api.find('bob')).toBeUndefined()
  })

  it('reads its options, falling back on what makes no sense', () => {
    expect(parseOptions({
      maxFriends: 0,
      guests: 'yes',
      rateLimit: { actions: 3 },
    })).toEqual({
      maxFriends: 200,
      maxRequests: 50,
      maxBlocked: 200,
      guests: false,
      presence: true,
      rateLimit: { actions: 3, perSeconds: 10 },
    })
  })
})

describe('logic graph nodes on the server', () => {
  it('registers them under the plugin and acts for the player a graph names', async () => {
    const { connect, api } = await start()
    await connect('ada')
    await connect('bob')
    const node = (type: string) => getNode(`@mavonengine/friends:${type}`)!
    expect(node('on.request').trigger).toBe('friends:request')

    const log = vi.fn()
    node('request').run!({ player: 'ada', friend: '', name: 'bob' }, { log } as never)
    await settle()
    node('accept').run!({ player: 'bob', friend: 'ada' }, { log } as never)
    await settle()
    expect(await api.areFriends('ada', 'bob')).toBe(true)

    expect(node('is').eval!({ player: 'ada', friend: 'bob' }, {} as never)).toEqual({ friends: true, online: true, blocked: false })
    expect(node('is').eval!({ player: 'ada', friend: 'cy' }, {} as never)).toEqual({ friends: false, online: false, blocked: false })
    expect(node('count').eval!({ player: 'bob' }, {} as never)).toEqual({ friends: 1, online: 1, requests: 0 })
  })
})
