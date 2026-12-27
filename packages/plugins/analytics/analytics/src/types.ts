import type { EventData } from './protocol'

export type { IpMode } from './privacy'
export type { EventData } from './protocol'

/**
 * One thing that was tracked, as every provider gets it. It was cleaned before any provider sees it: the URL keeps
 * only tracking parameters, the referrer only its origin, the user agent only the kind of browser, system and device.
 */
export interface AnalyticsEvent {
  /** The same for every provider, so a provider can tell a retry from a new event */
  id: string
  type: 'pageview' | 'event'
  /** The custom event's name, for `type: 'event'` */
  name?: string
  data?: EventData
  /** The page's path, with only tracking query parameters (`utm_*`, `ref`) */
  url: string
  /** The game's host name, `mygame.com` */
  hostname?: string
  /** The origin of the other site the visitor came from */
  referrer?: string
  title?: string
  screen?: string
  language?: string
  browser?: string
  os?: string
  device?: 'desktop' | 'mobile' | 'tablet'
  /** ISO 3166 country code, when the server sits behind a CDN that says (Cloudflare, Vercel, CloudFront) */
  country?: string
  /**
   * The visitor today: a hash made with a salt that changes every day and is then deleted, so it can't be followed
   * across days nor turned back into an address. Undefined for events the server tracked
   */
  visitorId?: string
  /** The visit: the visitor's events until it went quiet for `sessionMinutes` */
  sessionId?: string
  /** Tracked in the browser, or by the game server with `track()` */
  source: 'client' | 'server'
  /** ISO time it happened */
  at: string
  /**
   * The visitor's address and user agent, only for providers that set `wantsClient`, which send them on to a service
   * that works out sessions and countries itself. `ip` is as the plugin's `ip` option says, anonymized by default.
   * Never stored by this plugin
   */
  client?: { ip?: string, userAgent: string }
}

/**
 * Where tracked events go: the plugin's own database, Umami, Plausible, PostHog, a log. A provider plugin adds one in
 * its `setup()`:
 *
 * ```ts
 * setup(ctx) {
 *   ctx.plugin('@mavonengine/analytics')?.useProvider({
 *     name: 'my-service',
 *     wantsClient: true,
 *     async collectBatch(events) { await fetch(url, { method: 'POST', body: JSON.stringify(events) }) },
 *     collect: event => …,
 *   })
 * }
 * ```
 *
 * Providers run independently: one that throws or is slow never holds up another, nor the player's request.
 */
export interface AnalyticsProvider {
  /** Shown in the log and the admin page, e.g. `umami`. A provider added under a name that is taken replaces the other */
  readonly name: string
  /**
   * Hand its events over on the server's queue, in batches, tried again when they throw: for providers that call
   * another service, which can be slow or down. Off, `collect()` is called right away. Default true
   */
  readonly queued?: boolean
  /** How often a batch is tried before it is given up. Default 5 */
  readonly tries?: number
  /** Wait before trying a batch again, in ms. Default 10s, 1 minute, then 5 minutes */
  readonly backoffMs?: number | number[]
  /** Most events per batch. Default 50 */
  readonly batchSize?: number
  /**
   * Give it the visitor's address and user agent in `event.client`. The address is anonymized unless the plugin's
   * `ip` option says otherwise, and a queued provider never gets the full one: the queue may keep its jobs in the
   * database. Default false
   */
  readonly wantsClient?: boolean
  /** Take one event. A throw or rejection is a failed try */
  collect(event: AnalyticsEvent): void | Promise<void>
  /** Take several at once, when the service has a batch API. Called instead of `collect()` for batches */
  collectBatch?(events: AnalyticsEvent[]): void | Promise<void>
  /** Called when the provider is removed or replaced, or the server stops */
  close?(): void | Promise<void>
}

/** A range of time the stats cover */
export type StatsRange = '24h' | '7d' | '30d' | '90d'

export interface StatsRow {
  value: string
  count: number
}

/** What the plugin's own database says about a range, for its admin page and the game's code */
export interface AnalyticsStats {
  range: StatsRange
  from: string
  to: string
  pageviews: number
  /**
   * Visitors per day, added up: a visitor's id changes every day, so one person on three days counts three times.
   * That is what keeps the ids from following anyone
   */
  visitors: number
  visits: number
  events: number
  /** The most players connected to the game server at once */
  players: number
  /**
   * The same numbers, with the most players connected at once, per hour (24h) or day, oldest first, every slot there
   * even when nothing happened
   */
  series: { at: string, pageviews: number, visitors: number, visits: number, events: number, players: number }[]
  pages: StatsRow[]
  referrers: StatsRow[]
  browsers: StatsRow[]
  systems: StatsRow[]
  devices: StatsRow[]
  countries: StatsRow[]
  eventNames: StatsRow[]
}

/** How the server's analytics are used: `ctx.plugin('@mavonengine/analytics')`, or `analytics(server)` in the game */
export interface AnalyticsApi {
  /** Send events to `provider` from now on, besides the others. One with the same name is replaced */
  useProvider(provider: AnalyticsProvider): void
  /** Stop sending to the provider of that name. Returns whether there was one */
  removeProvider(name: string): boolean
  /** Names of the providers events go to */
  readonly providers: string[]
  /** Track something that happened on the server, e.g. `track('match_finished', { mode: 'duel' })`. Not tied to a visitor */
  track(name: string, data?: EventData): void
  /** Stats of the events the plugin keeps, in the database or else in memory. Undefined with `store: false` */
  stats(range?: StatsRange): Promise<AnalyticsStats | undefined>
}
