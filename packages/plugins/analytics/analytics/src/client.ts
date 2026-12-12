import type { ClientPlugin, ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { CollectBody, CollectEvent, EventData } from './protocol'
import { registerAnalyticsNodes } from './nodes'
import { cleanUrl, COLLECT_ROUTE, DEFAULT_PATH, MAX_EVENTS, MAX_NAME, referrerOrigin, TRACKING_PARAMS } from './protocol'

export type { EventData } from './protocol'

/**
 * Where the player's choice is kept, when the game asks for one. The only thing this plugin stores in the browser:
 * remembering a choice about tracking is strictly necessary, so it needs no consent of its own
 */
export const CONSENT_KEY = 'mavonengine.analytics.consent'

/** What the player said about being tracked: yes, no, or nothing yet */
export type Consent = 'granted' | 'denied' | 'unset'

export interface AnalyticsClientOptions {
  /** Where the server takes events. Default `/api/analytics` */
  path: string
  /**
   * Track nothing until the game calls `setConsent(true)`, e.g. from its cookie banner. Off, everyone is tracked
   * (cookielessly) unless they opted out with `setConsent(false)`, Do Not Track or Global Privacy Control. Default false
   */
  requireConsent: boolean
  /** Track nobody whose browser sends Do Not Track or Global Privacy Control. Default true */
  respectDoNotTrack: boolean
  /** Track a pageview on load and on every change of the page's path. Default true */
  autoTrack: boolean
  /** Query parameters page URLs keep. Default `utm_*` and `ref` */
  trackingParams: string[]
  /** How long events wait to be sent together, in ms. Default 1000 */
  flushMs: number
}

export function parseClientOptions(raw: Record<string, unknown> = {}): AnalyticsClientOptions {
  return {
    path: typeof raw.path === 'string' && raw.path.startsWith('/')
      ? raw.path.replace(/\/+$/, '')
      : DEFAULT_PATH,
    requireConsent: raw.requireConsent === true,
    respectDoNotTrack: raw.respectDoNotTrack !== false,
    autoTrack: raw.autoTrack !== false,
    trackingParams: Array.isArray(raw.trackingParams) && raw.trackingParams.every(p => typeof p === 'string')
      ? raw.trackingParams as string[]
      : TRACKING_PARAMS,
    flushMs: typeof raw.flushMs === 'number' && raw.flushMs >= 0
      ? raw.flushMs
      : 1000,
  }
}

/** What the game does with analytics in the browser: `ctx.plugin('@mavonengine/analytics')`, or the functions below */
export interface AnalyticsClient {
  /** Track a custom event, e.g. `track('level_complete', { level: 3 })`. Never put who the player is in `data` */
  track(name: string, data?: EventData): void
  /** Track a pageview of `url`, by default the current page. Only needed with `autoTrack` off */
  pageview(url?: string): void
  /** The player's choice: true to be tracked, false to not be. Kept in the browser */
  setConsent(granted: boolean): void
  /** What the player chose, `unset` before they did */
  consent(): Consent
  /** Whether what the game tracks is sent now */
  isTracking(): boolean
}

declare module '@mavonengine/core/Plugins/types' {
  interface ClientPluginApis {
    '@mavonengine/analytics': AnalyticsClient
  }
}

interface ClientState {
  options: AnalyticsClientOptions
  queue: CollectEvent[]
  timer?: ReturnType<typeof setTimeout>
  /** The last page a pageview was tracked for, so a replaceState() that keeps it isn't another view */
  lastUrl?: string
  /** Whether the first pageview, the one that has the referrer, was sent */
  referred: boolean
  autoStarted: boolean
}

const STATE = Symbol.for('mavonengine.analytics.client')

/** Kept on globalThis, so the game and the plugin share it even with two copies of this module in the bundle */
function state(): ClientState {
  return ((globalThis as Record<symbol, unknown>)[STATE] ??= {
    options: parseClientOptions(),
    queue: [],
    referred: false,
    autoStarted: false,
  }) as ClientState
}

function doNotTrack(): boolean {
  if (typeof navigator === 'undefined')
    return false
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean, msDoNotTrack?: string }
  const win = typeof window === 'undefined'
    ? undefined
    : window as Window & { doNotTrack?: string }
  return nav.doNotTrack === '1' || nav.doNotTrack === 'yes' || win?.doNotTrack === '1' || nav.globalPrivacyControl === true
}

export function consent(): Consent {
  try {
    const stored = localStorage.getItem(CONSENT_KEY)
    return stored === 'granted' || stored === 'denied'
      ? stored
      : 'unset'
  }
  catch {
    return 'unset'
  }
}

export function isTracking(): boolean {
  const { options } = state()
  if (options.respectDoNotTrack && doNotTrack())
    return false
  const given = consent()
  return options.requireConsent
    ? given === 'granted'
    : given !== 'denied'
}

function send(events: CollectEvent[], leaving: boolean) {
  const url = `${state().options.path}${COLLECT_ROUTE}`
  const body = JSON.stringify({ events } satisfies CollectBody)
  if (leaving && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    if (navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })))
      return
  }
  if (typeof fetch === 'function') {
    // keepalive: still sent when the page is closed right after
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'omit',
    }).catch(() => {})
  }
}

/** Send what waits now, e.g. as the page is closed */
export function flush(leaving = false) {
  const current = state()
  clearTimeout(current.timer)
  current.timer = undefined
  while (current.queue.length)
    send(current.queue.splice(0, MAX_EVENTS), leaving)
}

function enqueue(event: CollectEvent) {
  const current = state()
  if (!isTracking())
    return
  current.queue.push(event)
  if (current.queue.length >= MAX_EVENTS || current.options.flushMs === 0)
    flush()
  else
    current.timer ??= setTimeout(flush, current.options.flushMs)
}

function context(): Pick<CollectEvent, 'title' | 'screen' | 'language'> {
  return {
    title: typeof document === 'undefined'
      ? undefined
      : document.title || undefined,
    screen: typeof screen === 'undefined'
      ? undefined
      : `${screen.width}x${screen.height}`,
    language: typeof navigator === 'undefined'
      ? undefined
      : navigator.language || undefined,
  }
}

function currentUrl(): string {
  return typeof location === 'undefined'
    ? '/'
    : location.href
}

export function pageview(url = currentUrl()) {
  const current = state()
  const cleaned = cleanUrl(url, current.options.trackingParams, typeof location === 'undefined'
    ? undefined
    : location.href)
  if (!cleaned || cleaned === current.lastUrl || !isTracking())
    return
  current.lastUrl = cleaned

  let referrer: string | undefined
  if (!current.referred && typeof document !== 'undefined') {
    const origin = referrerOrigin(document.referrer)
    if (origin && origin !== location.origin)
      referrer = origin
  }
  current.referred = true
  enqueue({
    type: 'pageview',
    url: cleaned,
    referrer,
    ...context(),
  })
}

export function track(name: string, data?: EventData) {
  if (typeof name !== 'string' || !name || name.length > MAX_NAME)
    throw new TypeError(`An event name is 1 to ${MAX_NAME} characters`)
  const url = cleanUrl(currentUrl(), state().options.trackingParams) ?? '/'
  enqueue({
    type: 'event',
    name,
    url,
    data,
    ...context(),
  })
}

export function setConsent(granted: boolean) {
  const current = state()
  try {
    localStorage.setItem(CONSENT_KEY, granted
      ? 'granted'
      : 'denied')
  }
  catch {
    // Not kept: the game asks again next time
  }
  if (!granted) {
    // Nothing more goes out, not even what waited
    clearTimeout(current.timer)
    current.timer = undefined
    current.queue.length = 0
    return
  }
  // The page they are on counts, now that they agreed
  current.lastUrl = undefined
  if (current.options.autoTrack)
    pageview()
}

const api: AnalyticsClient = {
  track,
  pageview,
  setConsent,
  consent,
  isTracking,
}

/** Pageviews on load and whenever the game changes the path, e.g. a single page app's router */
function autoTrack() {
  const current = state()
  if (current.autoStarted || typeof window === 'undefined')
    return
  current.autoStarted = true

  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method]
    history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args)
      pageview()
      return result
    }
  }
  window.addEventListener('popstate', () => pageview())
  pageview()
}

const plugin: ClientPlugin = {
  name: 'Analytics',

  api: () => api,

  setup(ctx: ClientPluginContext) {
    const current = state()
    current.options = parseClientOptions(ctx.options)
    registerAnalyticsNodes(ctx, { track, setConsent, isTracking })
    if (typeof window === 'undefined')
      return
    // Hidden is the last moment a page reliably gets on mobile
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden')
        flush(true)
    })
    window.addEventListener('pagehide', () => flush(true))
    if (current.options.autoTrack)
      autoTrack()
  },
}

export default plugin
