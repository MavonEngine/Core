import type { IncomingMessage } from 'node:http'
import process from 'node:process'

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** What a reverse proxy adds to the requests it passes on */
const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'via',
]

/** Whether a URL's host is a name of this machine */
function isLocalHost(url: string): boolean {
  try {
    const { hostname } = new URL(url)
    return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
  }
  catch {
    return false
  }
}

/**
 * Whether a request was made on this machine. Not one that a reverse proxy or tunnel says it passed on, or that asks for
 * a public host name, as those connect from localhost for everyone.
 * A proxy that adds no header and asks for `localhost` itself, like a bare `proxy_pass` of nginx, can't be told apart.
 */
export function fromThisMachine(req: Pick<IncomingMessage, 'headers' | 'socket'>): boolean {
  return LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '')
    && !PROXY_HEADERS.some(header => req.headers[header] !== undefined)
    && isLocalHost(`http://${req.headers.host ?? ''}`)
}

/** Whether another site's page made the request, in this machine's browser */
function fromAnotherSite({ headers }: Pick<IncomingMessage, 'headers'>): boolean {
  return headers.origin === undefined
    ? headers['sec-fetch-site'] === 'cross-site'
    : !isLocalHost(headers.origin)
}

/**
 * Whether the game server answers a request without a token: only what was made on this machine, by a tool or a page of
 * its own, and as not every reverse proxy can be told apart, nothing in production.
 */
export function isLocalRequest(req: Pick<IncomingMessage, 'headers' | 'socket'>): boolean {
  return process.env.NODE_ENV !== 'production' && fromThisMachine(req) && !fromAnotherSite(req)
}
