import type { ServerChannel } from '@geckos.io/server'
import type { ServerPlugin, ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { ActionRequest, ActionResult, FriendAction, FriendEntry, FriendError, FriendEvent, FriendTarget, ListMessage, UpdateMessage } from './protocol'
import type { KnownPlayer, Limits } from './store'
import { triggerGraphEvent } from '@mavonengine/core/Graph/Logic/logicGraphObject'
import { describeError } from '@mavonengine/core/Utils/describeError'
import { registerFriendsNodes } from './nodes'
import { ACTION_MESSAGE, FRIEND_ACTIONS, graphEvent, LIST_MESSAGE, LIST_PAGE, MAX_ID, MAX_NAME, MAX_REQUEST_ID, RESULT_MESSAGE, UPDATE_MESSAGE } from './protocol'
import FriendStore, { migrations } from './store'

export { friendsNodes } from './nodes'
export type { FriendsNodeSide } from './nodes'
export * from './protocol'
export type { KnownPlayer } from './store'

export const PACKAGE = '@mavonengine/friends'

export interface FriendsOptions extends Limits {
  /** Let guest accounts have friends. Off, they neither send nor get requests. Default false */
  guests: boolean
  /** Tell friends who is in the game. Default true */
  presence: boolean
  /** How many actions a player may ask for within how many seconds. Default 20 per 10 s */
  rateLimit: { actions: number, perSeconds: number }
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback
}

export function parseOptions(raw: Record<string, unknown> = {}): FriendsOptions {
  const rate = (raw.rateLimit ?? {}) as Record<string, unknown>
  return {
    maxFriends: positive(raw.maxFriends, 200),
    maxRequests: positive(raw.maxRequests, 50),
    maxBlocked: positive(raw.maxBlocked, 200),
    guests: raw.guests === true,
    presence: raw.presence !== false,
    rateLimit: {
      actions: positive(rate.actions, 20),
      perSeconds: positive(rate.perSeconds, 10),
    },
  }
}

const MESSAGES: Record<FriendError, string> = {
  'invalid': 'That isn\'t something to do with friends',
  'not-found': 'No player by that name has played here',
  'ambiguous': 'More than one player goes by that name',
  'self': 'That is you',
  'guest': 'Guests have no friends list. Register to add friends',
  'already-friends': 'You are friends already',
  'already-requested': 'You already asked this player',
  'no-request': 'There is no such friend request',
  'not-friends': 'You aren\'t friends with this player',
  'not-blocked': 'You haven\'t blocked this player',
  'blocked': 'You blocked this player. Unblock them first',
  'unavailable': 'This player takes no friend requests right now',
  'limit': 'Your list is full',
  'rate-limited': 'Slow down a little',
  'no-database': 'Friends aren\'t kept: the server has no database',
  'failed': 'That didn\'t work',
}

/** What came of an action */
export interface FriendOutcome {
  ok: boolean
  error?: FriendError
  /** What the other account is to the one that acted now, null for nothing */
  entry?: FriendEntry | null
}

/** What a listener on the server is told */
export interface FriendsServerEvent {
  type: FriendEvent
  /** The account it happened to: who got the request, whose friend came online */
  account: string
  /** The other account */
  friend: { id: string, name: string }
}

type Actions = Record<FriendAction, (account: string, other: string) => Promise<FriendOutcome>>

/**
 * The friends of a server, for the game's code and other plugins. Accounts are named by id. The actions do what a
 * player's game asks for, without the checks on a player: no rate limit, and guests may.
 */
export interface FriendsApi extends Actions {
  areFriends(a: string, b: string): Promise<boolean>
  /** Whether `account` blocked `other`, e.g. to keep `other`'s chat messages from `account` */
  hasBlocked(account: string, other: string): Promise<boolean>
  /** The ids of an account's friends */
  friendsOf(account: string): Promise<string[]>
  /** Everything an account's game is sent: friends, requests both ways and who it blocked */
  list(account: string): Promise<FriendEntry[]>
  /** Whether the account is in the game right now */
  isOnline(account: string): boolean
  /** The account that goes by `name`, of those the server saw connect. Undefined for none, or more than one */
  find(name: string): Promise<KnownPlayer | undefined>
  /**
   * Be told what happens: a request, a friendship made or ended, and friends of connected players coming and going.
   * E.g. to notify who got a request by mail. Returns a function that stops it
   */
  on(listener: (event: FriendsServerEvent) => void): () => void
  /** Delete everything about an account, e.g. when the account is deleted */
  forget(account: string): Promise<void>
}

declare module '@mavonengine/core/Plugins/types' {
  interface ServerPluginApis {
    '@mavonengine/friends': FriendsApi
  }
}

interface Channel {
  emit(event: string, data: unknown, options?: { reliable?: boolean }): void
  on(event: string, callback: (data: unknown) => void): void
}

/** An account with a game open */
interface Connected {
  name: string
  channels: Set<Channel>
  /** What its games were told, kept so logic graphs can read it without waiting for the database */
  entries: Map<string, FriendEntry>
  /** Its list was sent and its friends were told it is here */
  announced: boolean
}

interface FriendsState {
  ctx: ServerPluginContext
  options: FriendsOptions
  store?: FriendStore
  accounts: Map<string, Connected>
  listeners: Set<(event: FriendsServerEvent) => void>
  /** When each account last asked for something, for the rate limit */
  asked: Map<string, number[]>
  /** Everything that reads or changes friends runs one after the other, so what games are told is what was stored */
  chain: Promise<unknown>
  api: FriendsApi
}

const STATES = Symbol.for('mavonengine.friends.states')

function registry(): WeakMap<object, FriendsState> {
  return ((globalThis as Record<symbol, unknown>)[STATES] ??= new WeakMap()) as WeakMap<object, FriendsState>
}

/** The friends of a server that runs this plugin, for the game's code. Undefined without it */
export function friends(server: object): FriendsApi | undefined {
  return registry().get(server)?.api
}

function serial<T>(state: FriendsState, task: () => Promise<T>): Promise<T> {
  const run = state.chain.then(task)
  state.chain = run.catch(() => {})
  return run
}

function isOnline(state: FriendsState, account: string): boolean {
  const connected = state.accounts.get(account)
  return !!connected?.announced && connected.channels.size > 0
}

/** An entry as a game is told it: with whether a friend is here */
function shown(state: FriendsState, entry: FriendEntry): FriendEntry {
  return {
    ...entry,
    online: entry.relation === 'friend' && state.options.presence && isOnline(state, entry.id),
  }
}

function emit(connected: Connected | undefined, event: string, data: unknown) {
  for (const channel of connected?.channels ?? [])
    channel.emit(event, data, { reliable: true })
}

function sendList(channel: Channel, entries: FriendEntry[]) {
  for (let at = 0; at === 0 || at < entries.length; at += LIST_PAGE) {
    channel.emit(LIST_MESSAGE, {
      entries: entries.slice(at, at + LIST_PAGE),
      first: at === 0,
      last: at + LIST_PAGE >= entries.length,
    } satisfies ListMessage, { reliable: true })
  }
}

/** Tell the game's listeners and the logic graphs on the server */
function fire(state: FriendsState, type: FriendEvent, account: string, friend: { id: string, name: string }) {
  for (const listener of state.listeners) {
    try {
      listener({ type, account, friend })
    }
    catch (err) {
      state.ctx.logger?.error(`Friends: a listener failed on ${type}: ${describeError(err)}`)
    }
  }
  try {
    triggerGraphEvent(graphEvent(type), { player: account, friend: friend.id, name: friend.name })
  }
  catch (err) {
    state.ctx.logger?.error(`Friends: a logic graph failed on ${type}: ${describeError(err)}`)
  }
}

/** What a change of `other` in `account`'s eyes is to tell */
function eventOf(before: FriendEntry | undefined, after: FriendEntry | undefined): FriendEvent | undefined {
  if (after?.relation === 'friend')
    return 'added'
  if (before?.relation === 'friend')
    return 'removed'
  return after?.relation === 'incoming'
    ? 'request'
    : undefined
}

/** `other` became something else to `account`: tell its games, and whoever listens */
function changed(state: FriendsState, account: string, other: string, before: FriendEntry | undefined, after: FriendEntry | undefined) {
  if (before?.relation === after?.relation)
    return
  const entry = after
    ? shown(state, after)
    : null
  const name = after?.name ?? before?.name ?? other
  const event = eventOf(before, after)

  const connected = state.accounts.get(account)
  if (connected) {
    if (entry)
      connected.entries.set(other, entry)
    else
      connected.entries.delete(other)
    emit(connected, UPDATE_MESSAGE, {
      id: other,
      entry,
      name,
      ...(event && { event }),
    } satisfies UpdateMessage)
  }
  if (event)
    fire(state, event, account, { id: other, name })
}

/** Tell the connected friends of `account` that it came or went */
function announce(state: FriendsState, account: string, event: 'online' | 'offline') {
  const connected = state.accounts.get(account)
  if (!connected || !state.options.presence)
    return
  for (const mine of connected.entries.values()) {
    const friend = mine.relation === 'friend'
      ? state.accounts.get(mine.id)
      : undefined
    const theirs = friend?.entries.get(account)
    if (!friend || theirs?.relation !== 'friend')
      continue
    const entry: FriendEntry = { ...theirs, online: event === 'online' }
    friend.entries.set(account, entry)
    emit(friend, UPDATE_MESSAGE, {
      id: account,
      entry,
      name: entry.name,
      event,
    } satisfies UpdateMessage)
    fire(state, event, mine.id, { id: account, name: entry.name })
  }
}

async function perform(state: FriendsState, action: FriendAction, account: string, other: string): Promise<FriendOutcome> {
  const store = state.store
  if (!store)
    return { ok: false, error: 'no-database' }
  return serial(state, async () => {
    const before = [await store.entry(account, other), await store.entry(other, account)]
    const outcome = await store.act(action, account, other, state.options)
    if (!outcome.ok)
      return outcome
    const after = [await store.entry(account, other), await store.entry(other, account)]
    changed(state, account, other, before[0], after[0])
    changed(state, other, account, before[1], after[1])
    return {
      ok: true,
      entry: after[0]
        ? shown(state, after[0])
        : null,
    }
  })
}

/** Find whom a player means, then do it. `asPlayer` adds what holds for players but not for the game's own code */
async function act(state: FriendsState, action: FriendAction, account: string, target: FriendTarget, asPlayer: { guest: boolean } | false): Promise<FriendOutcome> {
  const store = state.store
  if (!store)
    return { ok: false, error: 'no-database' }
  if (asPlayer && asPlayer.guest && !state.options.guests)
    return { ok: false, error: 'guest' }

  let other: KnownPlayer | undefined
  let id = target.id
  if (id) {
    other = await store.player(id)
  }
  else {
    const named = await store.playersNamed(target.name ?? '')
    if (named.length !== 1) {
      return {
        ok: false,
        error: named.length ? 'ambiguous' : 'not-found',
      }
    }
    other = named[0]
    id = other.id
  }

  // Undoing works on accounts the server no longer knows, starting something doesn't
  if (action === 'request' || action === 'block') {
    if (!other)
      return { ok: false, error: 'not-found' }
    if (action === 'request' && other.guest && !state.options.guests && id !== account)
      return { ok: false, error: 'unavailable' }
  }
  return perform(state, action, account, id)
}

function createState(ctx: ServerPluginContext): FriendsState {
  const state = {
    ctx,
    options: parseOptions(ctx.options),
    accounts: new Map(),
    listeners: new Set(),
    asked: new Map(),
    chain: Promise.resolve(),
  } as unknown as FriendsState

  const actions = Object.fromEntries(FRIEND_ACTIONS.map(action => [
    action,
    (account: string, other: string) => perform(state, action, account, other),
  ])) as Actions

  state.api = {
    ...actions,
    areFriends: async (a, b) => !!await state.store?.areFriends(a, b),
    hasBlocked: async (account, other) => !!await state.store?.hasBlocked(account, other),
    friendsOf: async account => await state.store?.friendsOf(account) ?? [],
    list: async account => (await state.store?.entries(account) ?? []).map(entry => shown(state, entry)),
    isOnline: account => isOnline(state, account),
    find: async (name) => {
      const named = await state.store?.playersNamed(name) ?? []
      return named.length === 1
        ? named[0]
        : undefined
    },
    on: (listener) => {
      state.listeners.add(listener)
      return () => void state.listeners.delete(listener)
    },
    forget: async (account) => {
      const store = state.store
      if (!store)
        return
      await serial(state, async () => {
        for (const other of await store.forget(account)) {
          const connected = state.accounts.get(other)
          const before = connected?.entries.get(account)
          if (!connected || !before)
            continue
          connected.entries.delete(account)
          emit(connected, UPDATE_MESSAGE, {
            id: account,
            entry: null,
            name: before.name,
            ...(before.relation === 'friend' && { event: 'removed' as const }),
          } satisfies UpdateMessage)
        }
        const own = state.accounts.get(account)
        if (own) {
          own.entries.clear()
          for (const channel of own.channels)
            sendList(channel, [])
        }
      })
    },
  }
  return state
}

/** Whether `account` may ask for one more thing now */
function allowed(state: FriendsState, account: string): boolean {
  const { actions, perSeconds } = state.options.rateLimit
  const now = Date.now()
  const recent = (state.asked.get(account) ?? []).filter(at => now - at < perSeconds * 1000)
  if (recent.length >= actions) {
    state.asked.set(account, recent)
    return false
  }
  recent.push(now)
  state.asked.set(account, recent)
  return true
}

function short(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/** What a player's game asks for. It is player input, so only what is asked for well is done */
function answer(state: FriendsState, channel: Channel, account: string, guest: boolean, raw: unknown) {
  const request = raw as Partial<ActionRequest> | null
  if (!request || typeof request !== 'object' || !short(request.requestId, MAX_REQUEST_ID))
    return
  const requestId = request.requestId
  const reply = (outcome: FriendOutcome) => channel.emit(RESULT_MESSAGE, {
    requestId,
    ...outcome,
    ...(outcome.error && { message: MESSAGES[outcome.error] }),
  } satisfies ActionResult, { reliable: true })

  const action = request.action
  const byId = short(request.id, MAX_ID)
  if (!action || !FRIEND_ACTIONS.includes(action) || (!byId && !short(request.name?.trim(), MAX_NAME))) {
    reply({ ok: false, error: 'invalid' })
    return
  }
  if (!allowed(state, account)) {
    reply({ ok: false, error: 'rate-limited' })
    return
  }

  const target: FriendTarget = byId
    ? { id: request.id }
    : { name: request.name }
  act(state, action, account, target, { guest }).then(reply, (err) => {
    state.ctx.logger?.error(`Friends: could not ${action}: ${(err as Error)?.message ?? err}`)
    reply({ ok: false, error: 'failed' })
  })
}

const plugin = {
  name: 'Friends',
  migrations,
  api(ctx: ServerPluginContext): FriendsApi {
    const state = createState(ctx)
    registry().set(ctx.server, state)
    return state.api
  },
  setup(ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (!state)
      return

    registerFriendsNodes(ctx, {
      act(player, action, target) {
        if (!player) {
          ctx.logger?.warn(`Friends: a logic graph asked to ${action} without a Player, which the server needs to know who does it`)
          return
        }
        act(state, action, player, target, false).then((outcome) => {
          if (!outcome.ok)
            ctx.logger?.debug?.(`Friends: a logic graph's ${action} for ${player} wasn't done: ${outcome.error}`)
        }, (err) => {
          ctx.logger?.error(`Friends: a logic graph's ${action} failed: ${(err as Error)?.message ?? err}`)
        })
      },
      entry(player, friend) {
        const entry = state.accounts.get(player)?.entries.get(friend)
        if (entry)
          return entry
        // Friendship goes both ways, so the friend's list answers for a player who isn't connected
        const theirs = state.accounts.get(friend)?.entries.get(player)
        return theirs?.relation === 'friend'
          ? {
              ...theirs,
              id: friend,
              name: state.accounts.get(friend)!.name,
              online: isOnline(state, friend),
            }
          : undefined
      },
      entries: player => [
        ...state.accounts.get(player)?.entries.values() ?? [],
      ],
    })

    if (!ctx.db) {
      ctx.logger?.error('Friends: no database, so nobody has friends. Install a database plugin such as @mavonengine/sqlite')
      return
    }
    state.store = new FriendStore(ctx.db, ctx.table('relations'), ctx.table('players'))
  },
  onConnection(channel: ServerChannel, _client: unknown, ctx: ServerPluginContext) {
    const identity = ctx.identity(channel)
    const state = registry().get(ctx.server)
    if (!identity || !state)
      return
    const account = identity.id
    const name = typeof identity.name === 'string' && identity.name
      ? identity.name
      : account
    const guest = identity.guest === true

    let connected = state.accounts.get(account)
    if (!connected) {
      state.accounts.set(account, connected = {
        name,
        channels: new Set(),
        entries: new Map(),
        announced: false,
      })
    }
    connected.name = name
    connected.channels.add(channel)
    channel.on(ACTION_MESSAGE, data => answer(state, channel, account, guest, data))

    const store = state.store
    if (!store)
      return
    const here = connected
    serial(state, async () => {
      if (!here.channels.has(channel))
        return
      await store.seen(account, name, guest)
      here.entries = new Map((await store.entries(account)).map(entry => [
        entry.id,
        shown(state, entry),
      ]))
      sendList(channel, [
        ...here.entries.values(),
      ])
      if (!here.announced) {
        here.announced = true
        announce(state, account, 'online')
      }
    }).catch((err) => {
      ctx.logger?.error(`Friends: could not load the friends of ${account}: ${(err as Error)?.message ?? err}`)
    })
  },
  onDisconnect(channel: ServerChannel, ctx: ServerPluginContext) {
    const identity = ctx.identity(channel)
    const state = registry().get(ctx.server)
    const connected = identity && state?.accounts.get(identity.id)
    if (!state || !connected)
      return
    connected.channels.delete(channel)
    if (connected.channels.size > 0)
      return
    // After what is still under way, and not when the player is back by then, e.g. on a reload
    void serial(state, async () => {
      if (connected.channels.size > 0 || state.accounts.get(identity!.id) !== connected)
        return
      if (connected.announced)
        announce(state, identity!.id, 'offline')
      state.accounts.delete(identity!.id)
      state.asked.delete(identity!.id)
    })
  },
  destroy(ctx: ServerPluginContext) {
    registry().delete(ctx.server)
  },
} satisfies ServerPlugin

export default plugin
