import type { AnalyticsEvent, AnalyticsProvider } from '@mavonengine/analytics/server'
import type { ServerPlugin, ServerPluginContext } from '@mavonengine/core/Plugins/types'
import process from 'node:process'

export const PACKAGE = '@mavonengine/umami'

/** The Umami to send to, overriding `url` in the options */
export const URL_ENV = 'MAVONENGINE_UMAMI_URL'
/** The website's id in Umami, overriding `websiteId` in the options */
export const WEBSITE_ID_ENV = 'MAVONENGINE_UMAMI_WEBSITE_ID'

/** Where Umami Cloud takes events */
export const UMAMI_CLOUD_URL = 'https://gateway.umami.is'

/** What the provider says it is when the event has no visitor of its own, e.g. one the server tracked */
export const USER_AGENT = 'MavonEngine-Analytics/1.0 (+https://mavonengine.com)'

export interface UmamiOptions {
  /** The Umami instance, e.g. `https://umami.example.com`. Default Umami Cloud */
  url: string
  /** The website's id, from Umami's website settings */
  websiteId?: string
  /**
   * Send batches to `/api/batch` rather than one request per event to `/api/send`, which older Umamis only have.
   * Default true, and always false for Umami Cloud: its gateway answers `/api/batch` with 400 "Missing website ID"
   */
  batch: boolean
  /** Give up on a request after this long, in ms. It is tried again later. Default 10000 */
  timeoutMs: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseOptions(raw: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env): UmamiOptions {
  const url = env[URL_ENV] || raw.url
  const websiteId = env[WEBSITE_ID_ENV] || raw.websiteId
  const base = typeof url === 'string' && url
    ? url.replace(/\/+$/, '')
    : UMAMI_CLOUD_URL
  return {
    url: base,
    websiteId: typeof websiteId === 'string' && UUID_RE.test(websiteId)
      ? websiteId
      : undefined,
    // Umami Cloud's gateway refuses /api/batch ("Missing website ID") whatever it's given
    batch: raw.batch !== false && base !== UMAMI_CLOUD_URL,
    timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0
      ? raw.timeoutMs
      : 10_000,
  }
}

/** What Umami's `/api/send` takes for one event */
export interface UmamiPayload {
  type: 'event'
  payload: {
    website: string
    hostname?: string
    url?: string
    referrer?: string
    title?: string
    screen?: string
    language?: string
    name?: string
    data?: Record<string, unknown>
    /** The visitor, so visitors behind the same anonymized address stay apart */
    id?: string
    ip?: string
    userAgent?: string
    /** Unix seconds: when it happened, not when a retry sent it */
    timestamp: number
  }
}

/** The event as Umami takes it. Umami starts a custom event's name with neither `=`, `+`, `-` nor `@` */
export function toUmami(event: AnalyticsEvent, websiteId: string): UmamiPayload {
  const payload: UmamiPayload['payload'] = {
    website: websiteId,
    timestamp: Math.floor(Date.parse(event.at) / 1000),
  }
  if (event.hostname)
    payload.hostname = event.hostname
  if (event.url)
    payload.url = event.url
  if (event.referrer)
    payload.referrer = event.referrer
  if (event.title)
    payload.title = event.title
  if (event.screen)
    payload.screen = event.screen
  if (event.language)
    payload.language = event.language
  if (event.type === 'event' && event.name)
    payload.name = event.name.replace(/^[=+\-@\s]+/, '') || 'event'
  if (event.data)
    payload.data = event.data
  if (event.visitorId)
    payload.id = event.visitorId
  else if (event.source === 'server')
    payload.id = 'server'
  if (event.client?.ip)
    payload.ip = event.client.ip
  if (event.client?.userAgent)
    payload.userAgent = event.client.userAgent
  return { type: 'event', payload }
}

interface Logger {
  warn(message: string): unknown
}

/**
 * The provider that sends events to Umami, for `useProvider()`. Queued, so events wait on the server's queue while
 * Umami can't be reached.
 */
export function umamiProvider(options: UmamiOptions & { websiteId: string }, logger?: Logger | null, fetcher: typeof fetch = fetch): AnalyticsProvider {
  const post = async (path: string, body: unknown, userAgent = USER_AGENT) => {
    const res = await fetcher(`${options.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Umami answered ${res.status}${text
        ? `: ${text.slice(0, 200)}`
        : ''}`)
    }
    return res
  }

  return {
    name: 'umami',
    queued: true,
    wantsClient: true,
    // Umami takes at most this many per batch request
    batchSize: 50,
    async collect(event) {
      await post('/api/send', toUmami(event, options.websiteId), event.client?.userAgent || USER_AGENT)
    },
    collectBatch: options.batch
      ? async (events) => {
        const res = await post('/api/batch', events.map(event => toUmami(event, options.websiteId)))
        // Not thrown: trying the batch again would count the events that did go in twice
        const result = await res.json().catch(() => undefined) as { errors?: number } | undefined
        if (result?.errors)
          logger?.warn(`Umami: ${result.errors} of ${events.length} events were refused`)
      }
      : undefined,
  }
}

/** What this plugin uses of the analytics plugin, by shape */
interface AnalyticsLike {
  useProvider(provider: AnalyticsProvider): void
}

export default {
  name: 'Umami',
  setup(ctx: ServerPluginContext) {
    const analytics = ctx.plugin<AnalyticsLike>('@mavonengine/analytics')
    if (!analytics) {
      ctx.logger?.error(`Umami: needs @mavonengine/analytics, which tracks what is sent. Install it with npx @mavonengine/cli install @mavonengine/analytics`)
      return
    }
    const options = parseOptions(ctx.options)
    if (!options.websiteId) {
      ctx.logger?.error(`Umami: no website id. Set "websiteId" in the options of ${PACKAGE} or ${WEBSITE_ID_ENV}, the id Umami shows in the website's settings`)
      return
    }
    analytics.useProvider(umamiProvider({ ...options, websiteId: options.websiteId }, ctx.logger))
  },
} satisfies ServerPlugin
