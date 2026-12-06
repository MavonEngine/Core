/** Where the server takes what the game tracks, by default */
export const DEFAULT_PATH = '/api/analytics'

/** POST `<path>/collect` with a `CollectBody`. Answers 204, whether the events were kept or not */
export const COLLECT_ROUTE = '/collect'

/** What a custom event may carry: flat, short values. Never put in it what tells who the player is */
export type EventData = Record<string, string | number | boolean | null>

/** One thing the game tracked, as the browser sends it */
export interface CollectEvent {
  type: 'pageview' | 'event'
  /** The page: its path, with only the query parameters in `TRACKING_PARAMS` */
  url: string
  /** The other site the player came from, its origin only. Left out for the game's own pages */
  referrer?: string
  title?: string
  /** `1920x1080` */
  screen?: string
  /** `en-US` */
  language?: string
  /** The event's name, for `type: 'event'` */
  name?: string
  data?: EventData
}

export interface CollectBody {
  events: CollectEvent[]
}

/** The query parameters a page's URL keeps: those that tell where a visit came from, not who made it */
export const TRACKING_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
]

/** Most events one request may carry */
export const MAX_EVENTS = 20
/** Longest event name */
export const MAX_NAME = 64
/** Longest URL, referrer or title */
export const MAX_URL = 512
/** Most keys an event's data may have */
export const MAX_DATA_KEYS = 20
/** Longest key or string value in an event's data */
export const MAX_DATA_VALUE = 200
/** Largest request body, in bytes */
export const MAX_BODY_BYTES = 32 * 1024

/**
 * The path of `url` with only the query parameters in `keep`, so a link with a token, an email or a search in it
 * doesn't end up in the analytics. Hash and origin are dropped. Undefined for what isn't a URL
 */
export function cleanUrl(url: string, keep: readonly string[] = TRACKING_PARAMS, base = 'http://game.invalid'): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url, base)
  }
  catch {
    return undefined
  }
  const query = new URLSearchParams()
  for (const name of keep) {
    const value = parsed.searchParams.get(name)
    if (value)
      query.set(name, value.slice(0, 100))
  }
  const search = query.toString()
  return `${parsed.pathname}${search
    ? `?${search}`
    : ''}`.slice(0, MAX_URL)
}

/** The origin of a referrer, `https://example.com`: never its path, which can say more than where the player came from */
export function referrerOrigin(referrer: string | undefined): string | undefined {
  if (!referrer)
    return undefined
  try {
    const url = new URL(referrer)
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.origin
      : undefined
  }
  catch {
    return undefined
  }
}
