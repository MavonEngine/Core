import type { NextFunction, Request, Response } from 'express'
import type { AdminToken } from '../../../Plugins/types'
import type { AdminLogin } from '../Admin/types'
import { Buffer } from 'node:buffer'
import { isLocalRequest } from './localRequest.js'

// Plugins import this file in Node, so what it imports at runtime needs its extension

export interface BasicAuthOptions {
  realm: string
  /** What is logged in to, in front of log messages: `Admin`, `Monitoring` */
  name: string
  /** The server's admin token: logs in as the password, with any user name, and as `Authorization: Bearer <token>` */
  adminToken?: AdminToken
  /** Logins next to the token. Read on every request, so more can be added later */
  logins?: readonly AdminLogin[]
  /** What a request from elsewhere is told while there is nothing to log in with, and only this machine gets in */
  localOnlyMessage: string
  /**
   * Answers a refused request with a page for `status`, telling `reason`. False when it sent nothing, e.g. because a
   * script asked: then the answer is plain text
   */
  errorPage?(req: Request, res: Response, status: number, reason: string): boolean
  logger?: { warn(message: string): unknown, error?(message: string): unknown } | null
  /** Failed logins per address before it is locked out. Default 10 */
  maxFailures?: number
  /** How long failures count and a lockout lasts. Default 5 minutes */
  lockoutMs?: number
  now?(): number
}

const BASIC_RE = /^Basic ([A-Z0-9+/=]+)$/i
const BEARER_RE = /^Bearer (\S+)$/i

/** `user:password` from an `Authorization: Basic …` header, or undefined if there is none or it is malformed */
export function parseBasicAuth(header: string | undefined): { user: string, password: string } | undefined {
  const encoded = header
    ? BASIC_RE.exec(header.trim())?.[1]
    : undefined
  if (!encoded)
    return undefined

  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon < 0
    ? undefined
    : {
        user: decoded.slice(0, colon),
        password: decoded.slice(colon + 1),
      }
}

/**
 * HTTP Basic login with the server's admin token or a login of its own, as Express middleware. Failures are throttled
 * per client address. With neither a token nor a login, only requests made on this machine get in, and none in production.
 */
export default class BasicAuth {
  private readonly failures = new Map<string, { count: number, since: number }>()
  private readonly maxFailures: number
  private readonly lockoutMs: number
  private readonly now: () => number

  constructor(private readonly options: BasicAuthOptions) {
    this.maxFailures = options.maxFailures ?? 10
    this.lockoutMs = options.lockoutMs ?? 5 * 60 * 1000
    this.now = options.now ?? Date.now
  }

  /** Whether logins are checked at all, rather than only letting this machine in */
  get requiresLogin(): boolean {
    return !!this.options.adminToken?.configured || !!this.options.logins?.length
  }

  readonly middleware = (req: Request, res: Response, next: NextFunction): void => {
    this.check(req, res).then((allowed) => {
      if (allowed)
        next()
    }, next)
  }

  /** Whether the request may pass. When not, it has been answered */
  async check(req: Request, res: Response): Promise<boolean> {
    if (!this.requiresLogin) {
      if (isLocalRequest(req))
        return true
      this.refuse(req, res, 403, this.options.localOnlyMessage)
      return false
    }

    // Behind a reverse proxy this is the visitor's address once Express's `trust proxy` is set, else the proxy's
    const address = req.ip ?? req.socket.remoteAddress ?? 'unknown'
    const lockedFor = this.lockedOutFor(address)
    if (lockedFor > 0) {
      res.setHeader('Retry-After', String(Math.ceil(lockedFor / 1000)))
      this.refuse(req, res, 429, 'Too many failed logins, try again later')
      return false
    }

    const { adminToken, logger, name, realm } = this.options
    const bearer = BEARER_RE.exec(req.headers.authorization?.trim() ?? '')?.[1]
    const basic = parseBasicAuth(req.headers.authorization)
    const allowed = (bearer !== undefined && !!adminToken?.matches(bearer))
      || (!!basic && (!!adminToken?.matches(basic.password) || await this.checkLogins(basic.user, basic.password)))
    if (allowed) {
      this.failures.delete(address)
      return true
    }

    if (basic || bearer !== undefined) {
      this.recordFailure(address)
      logger?.warn(`${name}: failed login ${basic
        ? `for "${basic.user}"`
        : 'with a token'} from ${address}`)
    }

    res.setHeader('WWW-Authenticate', `Basic realm="${realm.replace(/"/g, '')}", charset="UTF-8"`)
    this.refuse(req, res, 401, 'Login required')
    return false
  }

  private refuse(req: Request, res: Response, status: number, reason: string) {
    if (!this.options.errorPage?.(req, res, status, reason))
      res.status(status).type('text/plain').send(`${reason}\n`)
  }

  private async checkLogins(user: string, password: string): Promise<boolean> {
    for (const login of this.options.logins ?? []) {
      try {
        if (await login(user, password))
          return true
      }
      catch (err) {
        this.options.logger?.error?.(`${this.options.name}: a login check failed: ${(err as Error)?.message ?? err}`)
      }
    }
    return false
  }

  private lockedOutFor(address: string): number {
    const entry = this.failures.get(address)
    if (!entry)
      return 0

    const elapsed = this.now() - entry.since
    if (elapsed >= this.lockoutMs) {
      this.failures.delete(address)
      return 0
    }
    return entry.count >= this.maxFailures
      ? this.lockoutMs - elapsed
      : 0
  }

  private recordFailure(address: string) {
    const entry = this.failures.get(address)
    if (entry) {
      entry.count++
    }
    else {
      this.failures.set(address, {
        count: 1,
        since: this.now(),
      })
    }

    // Don't let an address scan grow this forever
    if (this.failures.size > 10000)
      this.failures.delete(this.failures.keys().next().value!)
  }
}
