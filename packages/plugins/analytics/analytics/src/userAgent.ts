/** What the analytics keep of a user agent: the kind of browser, system and device, never the string itself */
export interface ClientKind {
  browser?: string
  os?: string
  device: 'desktop' | 'mobile' | 'tablet'
}

const BOT_RE = /bot|crawl|spider|slurp|scrape|fetch|preview|monitor|lighthouse|headless|phantom|python|curl|wget|httpclient|java\/|go-http|node-fetch|axios|okhttp|facebookexternalhit|embedly|pingdom|uptime/i

/** Whether the user agent is a crawler, a link preview or a script rather than a player. Missing counts as a bot */
export function isBot(userAgent: string | undefined): boolean {
  return !userAgent || BOT_RE.test(userAgent)
}

/** First match wins: Edge and Opera say they are Chrome too, Chrome says it is Safari */
const BROWSERS: [string, RegExp][] = [
  ['Edge', /Edg(?:e|A|iOS)?\//],
  ['Opera', /OPR\/|Opera/],
  ['Samsung Internet', /SamsungBrowser\//],
  ['Firefox', /Firefox\/|FxiOS\//],
  ['Chrome', /Chrome\/|CriOS\//],
  ['Safari', /Version\/[\d.].*Safari\//],
]

const SYSTEMS: [string, RegExp][] = [
  ['iOS', /iPhone|iPad|iPod/],
  ['Android', /Android/],
  ['Windows', /Windows/],
  ['ChromeOS', /CrOS/],
  ['macOS', /Mac OS X|Macintosh/],
  ['Linux', /Linux/],
]

const TABLET_RE = /iPad|Tablet|Android(?!.*Mobile)/
const MOBILE_RE = /Mobi|iPhone|iPod|Android/

export function parseUserAgent(userAgent: string): ClientKind {
  return {
    browser: BROWSERS.find(([, re]) => re.test(userAgent))?.[0],
    os: SYSTEMS.find(([, re]) => re.test(userAgent))?.[0],
    device: TABLET_RE.test(userAgent)
      ? 'tablet'
      : MOBILE_RE.test(userAgent)
        ? 'mobile'
        : 'desktop',
  }
}
