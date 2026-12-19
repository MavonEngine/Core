import type { NodeDefinition } from '@mavonengine/core/Graph/NodeRegistry'
// @vitest-environment jsdom
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { FriendEntry, FriendNotice } from '../src/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { ACTION_MESSAGE, FRIEND_EVENT, friends, FRIENDS_CHANGE_EVENT, FriendsError, LIST_MESSAGE, RESULT_MESSAGE, UPDATE_MESSAGE } from '../src/client'

const triggerGraphEvent = vi.hoisted(() => vi.fn())
vi.mock('@mavonengine/core/Graph/Logic/logicGraphObject', () => ({ triggerGraphEvent }))

function entry(id: string, relation: FriendEntry['relation'], online = false): FriendEntry {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    relation,
    online,
    since: '2026-01-01T00:00:00.000Z',
  }
}

function socket() {
  const handlers = new Map<string, (data: unknown) => void>()
  return {
    userData: { id: 'me' },
    emit: vi.fn(),
    on: vi.fn((event: string, callback: (data: unknown) => void) => void handlers.set(event, callback)),
    receive: (event: string, data: unknown) => handlers.get(event)?.(data),
  }
}

function setup(options: Record<string, unknown> = {}) {
  const game = {
    trigger: vi.fn(),
    network: {
      socket: socket(),
    } as { socket?: ReturnType<typeof socket> },
  }
  const registerNode = vi.fn((definition: { type: string }) => `@mavonengine/friends:${definition.type}`)
  const ctx = {
    game,
    options,
    package: '@mavonengine/friends',
    logger: {
      error: vi.fn(),
      warn: vi.fn(),
    },
    registerNode,
  } as unknown as ClientPluginContext
  plugin.setup!(ctx)
  plugin.update!(0, ctx)
  return {
    game,
    ctx,
    registerNode,
    socket: game.network.socket!,
    api: friends(game),
  }
}

afterEach(() => {
  document.body.replaceChildren()
  triggerGraphEvent.mockClear()
  vi.useRealTimers()
})

describe('the friends client', () => {
  it('builds the list from the parts the server sends', () => {
    const { api, socket, game } = setup({ ui: false })
    const changes = vi.fn()
    api.onChange(changes)
    expect(api.loaded).toBe(false)

    socket.receive(LIST_MESSAGE, {
      entries: [
        entry('bob', 'friend', true),
      ],
      first: true,
      last: false,
    })
    expect(changes).not.toHaveBeenCalled()
    socket.receive(LIST_MESSAGE, {
      entries: [
        entry('cy', 'incoming'),
        { broken: true },
      ],
      first: false,
      last: true,
    })

    expect(api.loaded).toBe(true)
    expect(api.friends.map(e => e.id)).toEqual(['bob'])
    expect(api.incoming.map(e => e.id)).toEqual(['cy'])
    expect(api.outgoing).toEqual([])
    expect(api.get('bob')?.online).toBe(true)
    expect(changes).toHaveBeenCalledTimes(1)
    expect(game.trigger).toHaveBeenCalledWith(FRIENDS_CHANGE_EVENT, api.entries)
  })

  it('follows updates and tells what happened, to listeners, the game and logic graphs', () => {
    const { api, socket, game } = setup({ ui: false })
    const notices: FriendNotice[] = []
    api.on(notice => notices.push(notice))
    api.on(() => {
      throw new Error('a listener that fails')
    })

    socket.receive(UPDATE_MESSAGE, {
      id: 'bob',
      name: 'Bob',
      entry: entry('bob', 'incoming'),
      event: 'request',
    })
    expect(api.incoming).toHaveLength(1)
    expect(notices).toEqual([
      {
        type: 'request',
        friend: { id: 'bob', name: 'Bob' },
      },
    ])
    expect(game.trigger).toHaveBeenCalledWith(FRIEND_EVENT, notices[0])
    expect(triggerGraphEvent).toHaveBeenCalledWith('friends:request', { player: 'me', friend: 'bob', name: 'Bob' })

    socket.receive(UPDATE_MESSAGE, { id: 'bob', name: 'Bob', entry: null })
    expect(api.entries).toEqual([])
    expect(notices).toHaveLength(1)
  })

  it('asks the server and resolves with what the other player is now', async () => {
    const { api, socket } = setup({ ui: false })
    const asked = api.request('Bob')
    expect(socket.emit).toHaveBeenCalledWith(ACTION_MESSAGE, { requestId: 'r1', action: 'request', name: 'Bob' }, { reliable: true })
    socket.receive(RESULT_MESSAGE, {
      requestId: 'r1',
      ok: true,
      entry: entry('bob', 'outgoing'),
    })
    expect(await asked).toMatchObject({ id: 'bob', relation: 'outgoing' })

    const accepted = api.accept('cy')
    expect(socket.emit).toHaveBeenLastCalledWith(ACTION_MESSAGE, { requestId: 'r2', action: 'accept', id: 'cy' }, { reliable: true })
    socket.receive(RESULT_MESSAGE, {
      requestId: 'r2',
      ok: false,
      error: 'no-request',
      message: 'There is no such friend request',
    })
    await expect(accepted).rejects.toMatchObject({ name: 'FriendsError', code: 'no-request', message: 'There is no such friend request' })
  })

  it('gives up on an answer that doesn\'t come, and on a connection that changed', async () => {
    vi.useFakeTimers()
    const { api, game, ctx } = setup({ ui: false })
    const late = api.remove('bob')
    vi.advanceTimersByTime(10_000)
    await expect(late).rejects.toMatchObject({ code: 'timeout' })

    const lost = api.remove('bob')
    game.network.socket = socket()
    plugin.update!(0, ctx)
    await expect(lost).rejects.toBeInstanceOf(FriendsError)

    game.network.socket = undefined
    const offline = setup({ ui: false })
    offline.game.network.socket = undefined
    const fresh = friends({})
    await expect(fresh.request('bob')).rejects.toMatchObject({ code: 'not-connected' })
  })

  it('forgets the list of the connection before', () => {
    const { api, game, ctx, socket: first } = setup({ ui: false })
    first.receive(LIST_MESSAGE, {
      entries: [
        entry('bob', 'friend'),
      ],
      first: true,
      last: true,
    })
    game.network.socket = socket()
    plugin.update!(0, ctx)
    expect(api.entries).toEqual([])
    expect(api.loaded).toBe(false)
  })

  it('registers the graph nodes, which act as the player', () => {
    const { registerNode, socket } = setup({ ui: false })
    const definitions = registerNode.mock.calls.map(([definition]) => definition as NodeDefinition)
    expect(definitions).toHaveLength(14)

    definitions.find(d => d.type === 'block')!.run!({ player: 'someone-else', friend: 'bob' }, {
      log: vi.fn(),
    } as never)
    expect(socket.emit).toHaveBeenCalledWith(ACTION_MESSAGE, { requestId: 'r1', action: 'block', id: 'bob' }, { reliable: true })

    socket.receive(LIST_MESSAGE, {
      entries: [
        entry('bob', 'friend', true),
      ],
      first: true,
      last: true,
    })
    expect(definitions.find(d => d.type === 'is')!.eval!({ player: '', friend: 'bob' }, {} as never)).toEqual({ friends: true, online: true, blocked: false })
  })
})

describe('the friends panel', () => {
  it('opens with its key, but not while something is typed in', () => {
    const { api } = setup()
    const panel = api.panel!
    expect(panel.open).toBe(false)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'O' }))
    expect(panel.open).toBe(true)

    panel.input.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'o' }))
    expect(panel.open).toBe(true)
    panel.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(panel.open).toBe(false)
  })

  it('lists friends who are here first, counts waiting requests, and shows names as text', () => {
    const { api, socket } = setup()
    const panel = api.panel!
    socket.receive(LIST_MESSAGE, {
      entries: [
        entry('zed', 'friend'),
        entry('bob', 'friend', true),
        entry('cy', 'incoming'),
        {
          ...entry('x', 'outgoing'),
          name: '<img src=x>',
        },
      ],
      first: true,
      last: true,
    })

    const names = (relation: string) => [
      ...panel.panel.querySelectorAll(`ul[data-relation=${relation}] .mavonengine-friends-name`),
    ].map(el => el.textContent)
    expect(names('friend')).toEqual(['Bob', 'Zed'])
    expect(names('incoming')).toEqual(['Cy'])
    expect(names('outgoing')).toEqual(['<img src=x>'])
    expect(panel.panel.querySelector('img')).toBeNull()
    expect(panel.panel.querySelector('ul[data-relation=blocked]')).toBeNull()
    expect(panel.button.textContent).toBe('Friends1')
    expect(panel.panel.querySelectorAll('.mavonengine-friends-dot.online')).toHaveLength(1)
  })

  it('sends what is clicked and typed, and shows why it wasn\'t done', async () => {
    const { api, socket } = setup()
    const panel = api.panel!
    socket.receive(LIST_MESSAGE, {
      entries: [
        entry('cy', 'incoming'),
      ],
      first: true,
      last: true,
    })

    panel.panel.querySelector<HTMLButtonElement>('button[data-action=accept]')!.click()
    expect(socket.emit).toHaveBeenLastCalledWith(ACTION_MESSAGE, { requestId: 'r1', action: 'accept', id: 'cy' }, { reliable: true })

    panel.input.value = ' Dee '
    panel.panel.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    expect(socket.emit).toHaveBeenLastCalledWith(ACTION_MESSAGE, { requestId: 'r2', action: 'request', name: 'Dee' }, { reliable: true })
    expect(panel.input.value).toBe('')

    socket.receive(RESULT_MESSAGE, {
      requestId: 'r2',
      ok: false,
      error: 'not-found',
      message: 'No player by that name has played here',
    })
    await vi.waitFor(() => expect(panel.status.textContent).toBe('No player by that name has played here'))
  })

  it('is left out with ui off, and hidden in the editor', () => {
    expect(setup({ ui: false }).api.panel).toBeUndefined()
    const { api, ctx } = setup({ position: 'bottom-left' })
    expect(api.panel!.element.classList.contains('bottom-left')).toBe(true)
    plugin.editor!(ctx as never)
    expect(api.panel!.element.hidden).toBe(true)
  })
})
