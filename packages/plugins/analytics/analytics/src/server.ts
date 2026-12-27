import type { ServerChannel } from '@geckos.io/server'
import type ServerWorld from '@mavonengine/core/Networking/Server/World'
import type { ServerPlugin, ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { JobContext } from '@mavonengine/core/Queue/Job'
import type GameObject from '@mavonengine/core/World/GameObject'
import type { Express, Request, RequestHandler, Response } from 'express'
import type { IpMode } from './privacy'
import type { CollectEvent, EventData } from './protocol'
import type { EventStore } from './store'
import type { AnalyticsApi, AnalyticsEvent, AnalyticsProvider, StatsRange } from './types'
import { randomUUID } from 'node:crypto'
import Job from '@mavonengine/core/Queue/Job'
import { describeError } from '@mavonengine/core/Utils/describeError'
import { mountAdminPage } from './admin'
import MemoryStore, { MEMORY_EVENTS } from './memoryStore'
import { registerAnalyticsNodes } from './nodes'
import { DailySalt, ipFor, Sessions, visitorId } from './privacy'
import { cleanUrl, COLLECT_ROUTE, DEFAULT_PATH, MAX_BODY_BYTES, MAX_DATA_KEYS, MAX_DATA_VALUE, MAX_EVENTS, MAX_NAME, MAX_URL, referrerOrigin, TRACKING_PARAMS } from './protocol'
import AnalyticsStore, { hourOf, isRange, migrations, storeProvider } from './store'
import { isBot, parseUserAgent } from './userAgent'

export type { IpMode } from './privacy'
export { anonymizeIp } from './privacy'
export type { CollectBody, CollectEvent, EventData } from './protocol'
export { cleanUrl, DEFAULT_PATH, referrerOrigin, TRACKING_PARAMS } from './protocol'
export type { AnalyticsApi, AnalyticsEvent, AnalyticsProvider, AnalyticsStats, StatsRange, StatsRow } from './types'
export { isBot, parseUserAgent } from './userAgent'

export const PACKAGE = '@mavonengine/analytics'

/** The job a queued provider's batch waits on the queue as */
export const DELIVER_JOB = 'analytics:deliver'

declare module '@mavonengine/core/Plugins/types' {
  interface ServerPluginApis {
    '@mavonengine/analytics': AnalyticsApi
  }
}

export interface AnalyticsOptions {
  /** Where the browser sends what it tracks. Default `/api/analytics` */
  path: string
  /**
   * Keep events for the admin page and `stats()`: in the server's database, or in memory until the server restarts
   * when there is no database plugin. Default true
   */
  store: boolean
  /** Without a database, how many events memory keeps before the oldest go. Default 100000 */
  memoryEvents: number
  /** Delete kept events after this many days. 0 keeps them. Default 365 */
  retentionDays: number
  /** A visit ends after the visitor did nothing for this many minutes. Default 30 */
  sessionMinutes: number
  /** Drop what browsers that send `DNT: 1` or `Sec-GPC: 1` track. Default true */
  respectDoNotTrack: boolean
  /** How much of the visitor's address providers that want it get. Default `anonymized` */
  ip: IpMode
  /** Requests one address may send per minute, beyond which they are dropped. Default 120 */
  requestsPerMinute: number
  /** Query parameters page URLs keep, see `TRACKING_PARAMS` */
  trackingParams: string[]
  /** Take the visitor's country from the headers a CDN adds (Cloudflare, Vercel, CloudFront). Default true */
  countryHeaders: boolean
  /** The host name events are tracked under. Defaults to the host of the app URL, else the request's */
  hostname?: string
  /**
   * Keep a provider's batch among the queue's failed jobs once all its tries failed, to retry it by hand. It holds
   * the events, with anonymized addresses for providers that want them. Default false: forgotten
   */
  keepFailed: boolean
  /** How long events wait to be handed to providers together, in ms. Default 2000 */
  flushMs: number
}

const IP_MODES: IpMode[] = ['anonymized', 'full', 'none']

export function parseOptions(raw: Record<string, unknown> = {}): AnalyticsOptions {
  const number = (value: unknown, fallback: number, min = 0) => typeof value === 'number' && Number.isFinite(value) && value >= min
    ? value
    : fallback
  return {
    path: typeof raw.path === 'string' && raw.path.startsWith('/')
      ? raw.path.replace(/\/+$/, '')
      : DEFAULT_PATH,
    store: raw.store !== false,
    memoryEvents: Math.floor(number(raw.memoryEvents, MEMORY_EVENTS, 1)),
    retentionDays: number(raw.retentionDays, 365),
    sessionMinutes: number(raw.sessionMinutes, 30, 1),
    respectDoNotTrack: raw.respectDoNotTrack !== false,
    ip: IP_MODES.includes(raw.ip as IpMode)
      ? raw.ip as IpMode
      : 'anonymized',
    requestsPerMinute: Math.floor(number(raw.requestsPerMinute, 120, 1)),
    trackingParams: Array.isArray(raw.trackingParams) && raw.trackingParams.every(p => typeof p === 'string')
      ? raw.trackingParams as string[]
      : TRACKING_PARAMS,
    countryHeaders: raw.countryHeaders !== false,
    hostname: typeof raw.hostname === 'string' && raw.hostname
      ? raw.hostname
      : undefined,
    keepFailed: raw.keepFailed === true,
    flushMs: number(raw.flushMs, 2000),
  }
}

interface Registered {
  provider: AnalyticsProvider
  buffer: AnalyticsEvent[]
  timer?: ReturnType<typeof setTimeout>
}

interface AnalyticsState {
  ctx: ServerPluginContext
  options: AnalyticsOptions
  providers: Map<string, Registered>
  salt: DailySalt
  sessions: Sessions
  store?: EventStore
  pruner?: ReturnType<typeof setInterval>
  playerSampler?: ReturnType<typeof setInterval>
  /** The most players this server kept for the hour, so the store is only written to when there are more */
  playersKept: { hour: string, peak: number }
  requests: Map<string, { count: number, resetAt: number }>
  /** When a provider's failure was last logged, so one that is down doesn't flood the log */
  loggedAt: Map<string, number>
  /** Its `deliverJob()`, made once: the queue takes one class per job name */
  Deliver: ReturnType<typeof deliverJob>
  api: AnalyticsApi
}

const STATES = Symbol.for('mavonengine.analytics.states')

function registry(): WeakMap<object, AnalyticsState> {
  return ((globalThis as Record<symbol, unknown>)[STATES] ??= new WeakMap()) as WeakMap<object, AnalyticsState>
}

/** The analytics of a server that runs this plugin, for the game's code: `analytics(server)?.track('match_won')` */
export function analytics(server: object): AnalyticsApi | undefined {
  return registry().get(server)?.api
}

const LOG_EVERY_MS = 60_000

function logFailure(state: AnalyticsState, provider: string, err: unknown) {
  const now = Date.now()
  if (now - (state.loggedAt.get(provider) ?? 0) < LOG_EVERY_MS)
    return
  state.loggedAt.set(provider, now)
  state.ctx.logger?.error(`Analytics: provider ${provider} failed: ${(err as Error)?.message ?? err}`)
}

async function handOver(provider: AnalyticsProvider, events: AnalyticsEvent[]) {
  if (provider.collectBatch) {
    await provider.collectBatch(events)
    return
  }
  for (const event of events)
    await provider.collect(event)
}

interface DeliverData {
  provider: string
  events: AnalyticsEvent[]
}

/** A queued provider's batch. Made per server, as it hands over to that server's providers */
function deliverJob(state: AnalyticsState) {
  return class DeliverAnalytics extends Job<DeliverData> {
    static override jobName = DELIVER_JOB
    override queue = 'default'

    constructor(data: DeliverData) {
      super(data)
      const provider = state.providers.get(data.provider)?.provider
      this.tries = provider?.tries ?? 5
      this.backoffMs = provider?.backoffMs ?? [10_000, 60_000, 300_000]
    }

    async handle() {
      const registered = state.providers.get(this.data.provider)
      // Its plugin may not have set it up yet after a restart: wait for it like for a service that is down
      if (!registered)
        throw new Error(`No analytics provider ${JSON.stringify(this.data.provider)}`)
      await handOver(registered.provider, this.data.events)
    }

    override async failed(_error: Error, ctx: JobContext) {
      // The events don't stay in the database beyond the plugin's own retention, unless asked for
      if (!state.options.keepFailed)
        await state.ctx.queue.forget(ctx.id)
    }
  }
}

function flush(state: AnalyticsState, registered: Registered): Promise<void> {
  clearTimeout(registered.timer)
  registered.timer = undefined
  const { provider } = registered
  const events = registered.buffer.splice(0)
  if (!events.length)
    return Promise.resolve()

  const size = Math.max(1, provider.batchSize ?? 50)
  const batches: AnalyticsEvent[][] = []
  for (let i = 0; i < events.length; i += size)
    batches.push(events.slice(i, i + size))

  return Promise.all(batches.map(async (batch) => {
    try {
      if (provider.queued === false)
        await handOver(provider, batch)
      else
        await state.ctx.queue.dispatch(new state.Deliver({ provider: provider.name, events: batch }))
    }
    catch (err) {
      logFailure(state, provider.name, err)
    }
  })).then(() => {})
}

/** What `provider` gets of `event`: the visitor's address and user agent only when it wants them, as the options say */
function forProvider(state: AnalyticsState, provider: AnalyticsProvider, event: AnalyticsEvent, client?: { ip: string, userAgent: string }): AnalyticsEvent {
  if (!provider.wantsClient || !client)
    return event
  // A queued provider's events may be stored by the queue: never with the full address
  const mode = state.options.ip === 'full' && provider.queued !== false
    ? 'anonymized'
    : state.options.ip
  return {
    ...event,
    client: {
      ip: ipFor(mode, client.ip),
      userAgent: client.userAgent,
    },
  }
}

function dispatch(state: AnalyticsState, events: AnalyticsEvent[], client?: { ip: string, userAgent: string }) {
  for (const registered of state.providers.values()) {
    for (const event of events)
      registered.buffer.push(forProvider(state, registered.provider, event, client))
    if (registered.buffer.length >= (registered.provider.batchSize ?? 50) || state.options.flushMs === 0)
      void flush(state, registered)
    else
      registered.timer ??= setTimeout(() => void flush(state, registered), state.options.flushMs)
  }
}

function sanitizeData(raw: unknown): EventData | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const data: EventData = {}
  let keys = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (keys >= MAX_DATA_KEYS)
      break
    const name = key.slice(0, MAX_DATA_VALUE)
    if (typeof value === 'string')
      data[name] = value.slice(0, MAX_DATA_VALUE)
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean' || value === null)
      data[name] = value
    else
      continue
    keys++
  }
  return keys
    ? data
    : undefined
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value
    ? value.slice(0, max)
    : undefined
}

const SCREEN_RE = /^\d{1,5}x\d{1,5}$/
const LANGUAGE_RE = /^[a-z]{2,3}(?:-\w{2,8}){0,3}$/i
/** Event names: printable, so they can't break a log line or a table */
const NAME_RE = /^\P{Cc}+$/u
const COUNTRY_RE = /^[A-Z]{2}$/
const COUNTRY_HEADERS = ['cf-ipcountry', 'x-vercel-ip-country', 'cloudfront-viewer-country']

/** The event as the browser sent it, checked and cleaned, or undefined when it isn't one */
export function readEvent(raw: unknown, trackingParams: readonly string[]): Omit<AnalyticsEvent, 'id' | 'source' | 'at'> | undefined {
  const event = raw as Partial<CollectEvent> | null
  if (!event || typeof event !== 'object' || (event.type !== 'pageview' && event.type !== 'event'))
    return undefined
  const url = typeof event.url === 'string'
    ? cleanUrl(event.url, trackingParams)
    : undefined
  if (!url)
    return undefined
  const name = event.type === 'event'
    ? text(event.name, MAX_NAME)
    : undefined
  if (event.type === 'event' && (!name || !NAME_RE.test(name)))
    return undefined

  return {
    type: event.type,
    name,
    url,
    referrer: referrerOrigin(text(event.referrer, MAX_URL)),
    title: text(event.title, MAX_URL),
    screen: typeof event.screen === 'string' && SCREEN_RE.test(event.screen)
      ? event.screen
      : undefined,
    language: typeof event.language === 'string' && LANGUAGE_RE.test(event.language)
      ? event.language
      : undefined,
    data: event.type === 'event'
      ? sanitizeData(event.data)
      : undefined,
  }
}

function readJson(req: Request): Promise<unknown> {
  return new Promise((resolve) => {
    let body = ''
    let tooLarge = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
      if (body.length > MAX_BODY_BYTES) {
        tooLarge = true
        req.destroy()
      }
    })
    req.on('end', () => {
      if (tooLarge)
        return resolve(undefined)
      try {
        resolve(JSON.parse(body))
      }
      catch {
        resolve(undefined)
      }
    })
    req.on('error', () => resolve(undefined))
    req.on('close', () => resolve(undefined))
  })
}

/** Whether `address` sent more than its share this minute */
function limited(state: AnalyticsState, address: string): boolean {
  const now = Date.now()
  const entry = state.requests.get(address)
  if (entry && entry.resetAt > now)
    return ++entry.count > state.options.requestsPerMinute
  if (state.requests.size >= 10_000) {
    for (const [key, e] of state.requests) {
      if (e.resetAt <= now)
        state.requests.delete(key)
    }
    if (state.requests.size >= 10_000)
      state.requests.delete(state.requests.keys().next().value!)
  }
  state.requests.set(address, { count: 1, resetAt: now + 60_000 })
  return false
}

/** The `hostname` option, else the app URL's host */
function configuredHost(state: AnalyticsState): string | undefined {
  if (state.options.hostname)
    return state.options.hostname
  if (state.ctx.appUrl) {
    try {
      return new URL(state.ctx.appUrl).hostname
    }
    catch {}
  }
  return undefined
}

function hostnameOf(state: AnalyticsState, req: Request): string {
  return configuredHost(state) ?? req.hostname ?? ''
}

function countryOf(req: Request): string | undefined {
  for (const header of COUNTRY_HEADERS) {
    const value = req.headers[header]
    const code = typeof value === 'string'
      ? value.toUpperCase()
      : ''
    if (COUNTRY_RE.test(code) && code !== 'XX')
      return code
  }
  return undefined
}

const ROUTE_DOC = Symbol.for('mavonengine.routeDoc')

function describe(doc: { summary: string, description?: string, response?: string }): RequestHandler {
  const handler: RequestHandler = (_req, _res, next) => next()
  ;(handler as unknown as Record<symbol, unknown>)[ROUTE_DOC] = doc
  return handler
}

async function collect(state: AnalyticsState, req: Request, res: Response) {
  // Answered the same whatever happens to the events, so the page can't tell what was kept
  const done = () => void res.status(204).end()
  const { options } = state

  if (options.respectDoNotTrack && (req.headers.dnt === '1' || req.headers['sec-gpc'] === '1')) {
    req.resume()
    return done()
  }
  const userAgent = typeof req.headers['user-agent'] === 'string'
    ? req.headers['user-agent']
    : ''
  const ip = req.ip ?? req.socket.remoteAddress ?? ''
  if (isBot(userAgent) || limited(state, ip)) {
    req.resume()
    return done()
  }

  const body = await readJson(req) as { events?: unknown } | undefined
  done()
  const raw = Array.isArray(body?.events)
    ? body.events.slice(0, MAX_EVENTS)
    : []
  const read = raw.map(event => readEvent(event, options.trackingParams)).filter(event => event !== undefined)
  if (!read.length)
    return

  const hostname = hostnameOf(state, req)
  const visitor = visitorId(await state.salt.get(), hostname, ip, userAgent)
  const session = state.sessions.of(visitor)
  const kind = parseUserAgent(userAgent)
  const country = options.countryHeaders
    ? countryOf(req)
    : undefined
  const at = new Date().toISOString()

  const events: AnalyticsEvent[] = read.map(event => ({
    id: randomUUID(),
    ...event,
    hostname,
    browser: kind.browser,
    os: kind.os,
    device: kind.device,
    country,
    visitorId: visitor,
    sessionId: session,
    source: 'client',
    at,
  }))
  dispatch(state, events, { ip, userAgent })
}

function removeProvider(state: AnalyticsState, name: string): boolean {
  const registered = state.providers.get(name)
  if (!registered)
    return false
  state.providers.delete(name)
  void flush(state, registered)
    .then(() => registered.provider.close?.())
    .catch(err => logFailure(state, name, err))
  return true
}

function createState(ctx: ServerPluginContext): AnalyticsState {
  const options = parseOptions(ctx.options)
  const state = {
    ctx,
    options,
    providers: new Map(),
    salt: new DailySalt(undefined, ''),
    sessions: new Sessions(options.sessionMinutes * 60_000),
    requests: new Map(),
    loggedAt: new Map(),
    playersKept: { hour: '', peak: 0 },
  } as unknown as AnalyticsState

  state.api = {
    useProvider(provider) {
      if (!provider || typeof provider.name !== 'string' || !provider.name || typeof provider.collect !== 'function')
        throw new TypeError('An analytics provider needs a name and collect()')
      if (state.providers.has(provider.name))
        removeProvider(state, provider.name)
      state.providers.set(provider.name, { provider, buffer: [] })
      ctx.logger?.info(`Analytics: sending events to ${provider.name}`)
    },
    removeProvider: name => removeProvider(state, name),
    get providers() {
      return [
        ...state.providers.keys(),
      ]
    },
    track(name, data) {
      if (typeof name !== 'string' || !name || name.length > MAX_NAME)
        throw new TypeError(`An event name is 1 to ${MAX_NAME} characters`)
      dispatch(state, [
        {
          id: randomUUID(),
          type: 'event',
          name,
          data: sanitizeData(data),
          url: '',
          hostname: configuredHost(state),
          source: 'server',
          at: new Date().toISOString(),
        },
      ])
    },
    stats: async (range: StatsRange = '7d') => state.store?.stats(isRange(range)
      ? range
      : '7d'),
  }
  state.Deliver = deliverJob(state)
  ctx.queue.register(state.Deliver)
  return state
}

/** How often connected players are counted, besides when one connects: for those who stay into the next hour */
const PLAYERS_EVERY_MS = 30_000

/** Keep how many players are connected now, when it is the most of this hour. Bots and editors aren't counted */
async function samplePlayers(state: AnalyticsState) {
  if (!state.store)
    return
  const world = state.ctx.server.game?.world as ServerWorld | undefined
  const count = world?.players.filter(player => player.channel && !player.garbageCollect).length ?? 0
  const hour = hourOf(Date.now())
  const before = state.playersKept
  if (!count || (before.hour === hour && before.peak >= count))
    return
  const kept = { hour, peak: count }
  state.playersKept = kept
  try {
    await state.store.addPlayers(count)
  }
  catch (err) {
    // Tried again with the next sample
    if (state.playersKept === kept)
      state.playersKept = before
    state.ctx.logger?.error(`Analytics: could not keep the player count: ${describeError(err)}`)
  }
}

async function prune(state: AnalyticsState) {
  if (!state.store || !state.options.retentionDays)
    return
  try {
    const deleted = await state.store.prune(state.options.retentionDays)
    if (deleted)
      state.ctx.logger?.info(`Analytics: deleted ${deleted} events older than ${state.options.retentionDays} days`)
  }
  catch (err) {
    state.ctx.logger?.error(`Analytics: could not delete old events: ${(err as Error)?.message ?? err}`)
  }
}

export default {
  name: 'Analytics',
  migrations,

  api(ctx: ServerPluginContext): AnalyticsApi {
    const state = createState(ctx)
    registry().set(ctx.server, state)
    return state.api
  },

  setup(ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (!state)
      return
    registerAnalyticsNodes(ctx, { track: state.api.track })
    state.salt = new DailySalt(ctx.db, ctx.table('salts'))
    if (!state.options.store)
      return
    if (ctx.db) {
      state.store = new AnalyticsStore(ctx.db, ctx.table('events'), ctx.table('players'))
    }
    else {
      state.store = new MemoryStore(state.options.memoryEvents)
      ctx.logger?.info(`Analytics: no database plugin such as @mavonengine/sqlite, so events are kept in memory until the server restarts`)
    }
    state.api.useProvider(storeProvider(state.store))
    void prune(state)
    state.pruner = setInterval(() => void prune(state), 3_600_000)
    state.pruner.unref?.()
    state.playerSampler = setInterval(() => void samplePlayers(state), PLAYERS_EVERY_MS)
    state.playerSampler.unref?.()
  },

  onConnection(_channel: ServerChannel, _client: GameObject, ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (state)
      void samplePlayers(state)
  },

  http(app: Express, ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (!state)
      return
    app.post(`${state.options.path}${COLLECT_ROUTE}`, describe({
      summary: 'Pageviews and events the game tracked in the browser',
      description: 'Body `{ events: CollectEvent[] }`. Dropped for bots, Do Not Track and Global Privacy Control',
      response: '204, whatever was kept',
    }), (req, res) => {
      collect(state, req, res).catch((err: unknown) => {
        ctx.logger?.error(`Analytics: could not take events: ${describeError(err)}`)
        if (!res.headersSent)
          res.status(204).end()
      })
    })
    // Every pageview would bury the rest of the dashboard's HTTP tab
    ctx.server.requests?.ignorePrefix?.(`${state.options.path}/`)
    if (ctx.admin)
      mountAdminPage(app, ctx.admin, () => state.store, () => state.api.providers)
  },

  async destroy(ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (!state)
      return
    registry().delete(ctx.server)
    clearInterval(state.pruner)
    clearInterval(state.playerSampler)
    await Promise.all([
      ...state.providers.values(),
    ].map(registered => flush(state, registered)))
    await Promise.all([
      ...state.providers.values(),
    ].map(async ({ provider }) => {
      try {
        await provider.close?.()
      }
      catch (err) {
        logFailure(state, provider.name, err)
      }
    }))
    state.sessions.clear()
  },
} satisfies ServerPlugin
