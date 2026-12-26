import type { Request } from 'express'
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

/**
 * Whether a request was made on this machine, for what only answers its own developer until there's a token. A reverse
 * proxy on the same machine connects from localhost for everyone, so one that says it passed the request on isn't
 * local; and as not every proxy says so, nothing is in production.
 */
export function isLocalRequest(req: Pick<Request, 'headers' | 'socket'>): boolean {
  return process.env.NODE_ENV !== 'production'
    && LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '')
    && !PROXY_HEADERS.some(header => req.headers[header] !== undefined)
}
