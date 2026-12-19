import type { ClientPlugin, ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { FriendsPosition } from './FriendsPanel'
import type { ActionRequest, ActionResult, FriendAction, FriendEntry, FriendNotice, FriendTarget, ListMessage, UpdateMessage } from './protocol'
import { triggerGraphEvent } from '@mavonengine/core/Graph/Logic/logicGraphObject'
import { identityOf } from '@mavonengine/core/Networking/identity'
import { describeError } from '@mavonengine/core/Utils/describeError'
import FriendsPanel from './FriendsPanel'
import { registerFriendsNodes } from './nodes'
import { ACTION_MESSAGE, FRIEND_EVENT, FRIEND_EVENTS, FRIENDS_CHANGE_EVENT, graphEvent, LIST_MESSAGE, RESULT_MESSAGE, UPDATE_MESSAGE } from './protocol'

export { default as FriendsPanel } from './FriendsPanel'
export type { FriendsPanelOptions, FriendsPosition } from './FriendsPanel'
export { friendsNodes } from './nodes'
export type { FriendsNodeSide } from './nodes'
export * from './protocol'

export interface FriendsClientOptions {
  /** Don't put the friends list on screen: the game shows it itself, see `friends(game)` */
  ui?: boolean
  /** Key that opens and closes the list. Default `o` */
  toggleKey?: string
  /** Corner of the page the list sits in: `top-right` (default), `top-left`, `bottom-right` or `bottom-left` */
  position?: FriendsPosition
}

/** How long an action may take before it is given up, in ms */
export const REQUEST_TIMEOUT_MS = 10_000

/** Why an action wasn't done: `code` is the server's `FriendError`, the message says it in words */
export class FriendsError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'FriendsError'
  }
}

/** Whom an action is about: a name as the player typed it, or an account by id */
export type Target = string | FriendTarget

/**
 * What a game does with friends in the browser. Get it with `friends(game)`, also before the game has connected.
 * The actions resolve with what the other player is to this one now (null for nothing), and reject with a
 * `FriendsError` when the server didn't do it.
 */
export interface FriendsClient {
  /** Everyone who is something to the player: friends, requests both ways, and who it blocked */
  readonly entries: readonly FriendEntry[]
  readonly friends: readonly FriendEntry[]
  /** Friend requests the player hasn't answered */
  readonly incoming: readonly FriendEntry[]
  /** Friend requests the player sent that weren't answered */
  readonly outgoing: readonly FriendEntry[]
  readonly blocked: readonly FriendEntry[]
  /** Whether the server sent the list since the game connected */
  readonly loaded: boolean
  /** What an account is to the player, by id */
  get(id: string): FriendEntry | undefined
  /** Ask a player to be friends: `request('Ada')` by name, `request({ id })` by account. Accepts when they asked first */
  request(target: Target): Promise<FriendEntry | null>
  accept(id: string): Promise<FriendEntry | null>
  decline(id: string): Promise<FriendEntry | null>
  /** Take back a request the player sent */
  cancel(id: string): Promise<FriendEntry | null>
  remove(id: string): Promise<FriendEntry | null>
  block(target: Target): Promise<FriendEntry | null>
  unblock(id: string): Promise<FriendEntry | null>
  /** Be told whenever the list changed, e.g. to draw it again. Returns a function that stops that */
  onChange(listener: (entries: readonly FriendEntry[]) => void): () => void
  /** Be told what happened: a request came in, a friend was added or removed, came online or left */
  on(listener: (notice: FriendNotice) => void): () => void
  /** The list on screen. Undefined with `ui: false` */
  readonly panel: FriendsPanel | undefined
}

declare module '@mavonengine/core/Plugins/types' {
  interface ClientPluginApis {
    '@mavonengine/friends': FriendsClient
  }
}

/** The parts of the game's connection used, which is what geckos.io's ClientChannel has */
interface Socket {
  on(event: string, callback: (data: unknown) => void): void
  emit(event: string, data: unknown, options?: { reliable?: boolean }): void
  userData?: unknown
}

interface GameLike {
  trigger?(name: string, event?: unknown): void
  network?: { socket?: Socket }
}

interface Pending {
  resolve(result: ActionResult): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface ClientState {
  game: GameLike
  socket?: Socket
  entries: Map<string, FriendEntry>
  loaded: boolean
  changeListeners: Set<(entries: readonly FriendEntry[]) => void>
  noticeListeners: Set<(notice: FriendNotice) => void>
  pending: Map<string, Pending>
  nextRequest: number
  panel?: FriendsPanel
  logger?: ClientPluginContext['logger']
  api: FriendsClient
}

/** Kept on globalThis, so the game and the plugin share it even with two copies of this module in the bundle */
const STATES = Symbol.for('mavonengine.friends.clients')

function tell<T>(state: ClientState, listeners: Set<(value: T) => void>, value: T) {
  for (const listener of listeners) {
    try {
      listener(value)
    }
    catch (err) {
      state.logger?.error(`Friends: a listener failed: ${describeError(err)}`)
    }
  }
}

function changed(state: ClientState) {
  const entries = [
    ...state.entries.values(),
  ]
  state.panel?.render(entries)
  state.game.trigger?.(FRIENDS_CHANGE_EVENT, entries)
  tell(state, state.changeListeners, entries)
}

function act(state: ClientState, action: FriendAction, target: Target): Promise<FriendEntry | null> {
  const socket = state.socket
  if (!socket)
    return Promise.reject(new FriendsError('Not connected to the game server', 'not-connected'))

  const requestId = `r${++state.nextRequest}`
  return new Promise<ActionResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(requestId)
      reject(new FriendsError('The game server didn\'t answer in time', 'timeout'))
    }, REQUEST_TIMEOUT_MS)
    state.pending.set(requestId, { resolve, reject, timer })
    socket.emit(ACTION_MESSAGE, {
      requestId,
      action,
      ...(typeof target === 'string'
        ? { name: target }
        : target),
    } satisfies ActionRequest, { reliable: true })
  }).then((result) => {
    if (!result.ok)
      throw new FriendsError(result.message ?? result.error ?? 'That didn\'t work', result.error ?? 'failed')
    return result.entry ?? null
  })
}

function withRelation(state: ClientState, relation: FriendEntry['relation']): FriendEntry[] {
  return [
    ...state.entries.values(),
  ].filter(entry => entry.relation === relation)
}

function stateOf(game: object): ClientState {
  const registry = ((globalThis as Record<symbol, unknown>)[STATES] ??= new WeakMap()) as WeakMap<object, ClientState>
  const state = registry.get(game)
  if (state)
    return state

  const subscribe = <T>(listeners: Set<(value: T) => void>) => (listener: (value: T) => void) => {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }
  const changeListeners = new Set<(entries: readonly FriendEntry[]) => void>()
  const noticeListeners = new Set<(notice: FriendNotice) => void>()

  const created: ClientState = {
    game: game as GameLike,
    entries: new Map(),
    loaded: false,
    changeListeners,
    noticeListeners,
    pending: new Map(),
    nextRequest: 0,
    api: {
      get entries() {
        return [
          ...created.entries.values(),
        ]
      },
      get friends() {
        return withRelation(created, 'friend')
      },
      get incoming() {
        return withRelation(created, 'incoming')
      },
      get outgoing() {
        return withRelation(created, 'outgoing')
      },
      get blocked() {
        return withRelation(created, 'blocked')
      },
      get loaded() {
        return created.loaded
      },
      get: id => created.entries.get(id),
      request: target => act(created, 'request', target),
      accept: id => act(created, 'accept', { id }),
      decline: id => act(created, 'decline', { id }),
      cancel: id => act(created, 'cancel', { id }),
      remove: id => act(created, 'remove', { id }),
      block: target => act(created, 'block', target),
      unblock: id => act(created, 'unblock', { id }),
      onChange: subscribe(changeListeners),
      on: subscribe(noticeListeners),
      get panel() {
        return created.panel
      },
    },
  }
  registry.set(game, created)
  return created
}

/** The friends of a game: `friends(game).request('Ada')`, `friends(game).onChange(draw)` */
export function friends(game: object): FriendsClient {
  return stateOf(game).api
}

function isEntry(value: unknown): value is FriendEntry {
  const entry = value as FriendEntry
  return !!entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.relation === 'string'
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value
    ? value
    : undefined
}

const plugin: ClientPlugin = {
  name: 'Friends',

  api(ctx: ClientPluginContext) {
    return stateOf(ctx.game).api
  },

  setup(ctx) {
    const options = ctx.options as FriendsClientOptions
    const state = stateOf(ctx.game)
    state.logger = ctx.logger

    registerFriendsNodes(ctx, {
      // In the browser the player is always the one playing
      act: (_player, action, target) => void act(state, action, target).catch((err) => {
        ctx.logger?.warn(`Friends: a logic graph's ${action} wasn't done: ${(err as Error)?.message ?? err}`)
      }),
      entry: (_player, friend) => state.entries.get(friend),
      entries: () => [
        ...state.entries.values(),
      ],
    })

    if (options.ui === false || typeof document === 'undefined')
      return
    state.panel = new FriendsPanel({
      act: (action, target) => act(state, action, target),
      toggleKey: text(options.toggleKey),
      position: text(options.position) as FriendsPosition | undefined,
    })
  },

  /** The game connects whenever it wants to, so the connection is looked for until it is there */
  update(_delta, ctx) {
    const state = stateOf(ctx.game)
    const game = ctx.game as unknown as GameLike
    const socket = game.network?.socket
    if (!socket || state.socket === socket)
      return

    // Answers to requests on the connection before won't come any more, and its list may be another account's
    for (const [requestId, pending] of state.pending) {
      clearTimeout(pending.timer)
      pending.reject(new FriendsError('The connection to the game server changed', 'not-connected'))
      state.pending.delete(requestId)
    }
    state.socket = socket
    state.loaded = false
    if (state.entries.size > 0) {
      state.entries.clear()
      changed(state)
    }

    socket.on(LIST_MESSAGE, (data) => {
      const message = data as ListMessage | null
      if (!message || !Array.isArray(message.entries))
        return
      if (message.first)
        state.entries.clear()
      for (const entry of message.entries.filter(isEntry))
        state.entries.set(entry.id, entry)
      if (message.last) {
        state.loaded = true
        changed(state)
      }
    })

    socket.on(UPDATE_MESSAGE, (data) => {
      const update = data as UpdateMessage | null
      if (!update || typeof update.id !== 'string')
        return
      if (isEntry(update.entry))
        state.entries.set(update.id, update.entry)
      else
        state.entries.delete(update.id)
      changed(state)

      if (!update.event || !FRIEND_EVENTS.includes(update.event))
        return
      const friend = { id: update.id, name: text(update.name) ?? update.id }
      const notice: FriendNotice = { type: update.event, friend }
      game.trigger?.(FRIEND_EVENT, notice)
      tell(state, state.noticeListeners, notice)
      triggerGraphEvent(graphEvent(update.event), { player: identityOf(socket)?.id ?? '', friend: friend.id, name: friend.name })
    })

    socket.on(RESULT_MESSAGE, (data) => {
      const result = data as ActionResult | null
      const pending = result && typeof result.requestId === 'string'
        ? state.pending.get(result.requestId)
        : undefined
      if (!pending)
        return
      clearTimeout(pending.timer)
      state.pending.delete(result!.requestId)
      pending.resolve(result!)
    })
  },

  /** The editor takes the whole page, and whoever runs it is no player */
  editor(ctx) {
    stateOf(ctx.game).panel?.hide()
  },
}

export default plugin
