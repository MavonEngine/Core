import type { AdminToken } from '@mavonengine/core/Plugins/types'
import type { PasswordVerifier } from './htpasswd'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import CoreBasicAuth from '@mavonengine/core/Networking/Server/Http/BasicAuth'
import { parseHtpasswd, safeEqual } from './htpasswd'

export interface Logger {
  info(message: string): void
  warn(message: string): void
}

/** Where the allowed users come from */
export type CredentialSource
  = | { kind: 'htpasswd', path: string }
    | { kind: 'user', user: string, password: string }

export interface BasicAuthOptions {
  realm: string
  /** Users of the dashboard's own. Without any and without an admin token, only requests from this machine are let in */
  credentials?: CredentialSource
  /**
   * The game server's admin token. It logs in as the password, with any user name, and as `Authorization: Bearer <token>`,
   * so the dashboard needs no secret of its own.
   */
  adminToken?: AdminToken
  logger?: Logger
  /** How long a checked login is remembered, so bcrypt doesn't run on every poll. Default 10 minutes */
  cacheMs?: number
  /** Failed logins per address before it is locked out. Default 10 */
  maxFailures?: number
  /** How long failures count and a lockout lasts. Default 5 minutes */
  lockoutMs?: number
  now?(): number
}

/** Don't re-stat the htpasswd file more often than this */
const RELOAD_CHECK_MS = 2000

/**
 * HTTP Basic auth against an htpasswd file or a single user, as Express middleware.
 * Core's login, with users of its own: logins that passed are cached for a while, and the htpasswd file is re-read
 * when it changes.
 */
export default class BasicAuth extends CoreBasicAuth {
  private users = new Map<string, PasswordVerifier>()
  private htpasswdMtime = -1
  private lastReloadCheck = -Infinity
  /** sha256 of user + password → when the login stops counting as checked */
  private verified = new Map<string, number>()

  private readonly cacheMs: number
  private readonly clock: () => number

  constructor(private readonly monitoring: BasicAuthOptions) {
    const { credentials, ...options } = monitoring
    super({
      ...options,
      name: 'Monitoring',
      logins: credentials
        ? [
            (user, password) => this.verify(user, password),
          ]
        : [],
      localOnlyMessage: 'Monitoring is only available from this machine until a login is configured, see the @mavonengine/http-monitoring README',
    })
    this.cacheMs = options.cacheMs ?? 10 * 60 * 1000
    this.clock = options.now ?? Date.now

    if (credentials?.kind === 'user') {
      const { user, password } = credentials
      this.users.set(user, async candidate => safeEqual(candidate, password))
    }
    else if (credentials?.kind === 'htpasswd') {
      // Throws when the file can't be read, so a typo in the path fails at startup instead of locking everyone out
      this.reloadHtpasswd(true)
    }
  }

  get userCount(): number {
    return this.users.size
  }

  /**
   * Check a login, from the cache when it passed recently.
   */
  async verify(user: string, password: string): Promise<boolean> {
    this.reloadHtpasswdIfChanged()

    const verifyPassword = this.users.get(user)
    if (!verifyPassword)
      return false

    const key = createHash('sha256').update(user).update('\0').update(password).digest('base64')
    const until = this.verified.get(key)
    if (until !== undefined && until > this.clock())
      return true

    if (!await verifyPassword(password))
      return false

    this.verified.set(key, this.clock() + this.cacheMs)
    return true
  }

  private reloadHtpasswdIfChanged() {
    if (this.monitoring.credentials?.kind !== 'htpasswd')
      return
    if (this.clock() - this.lastReloadCheck < RELOAD_CHECK_MS)
      return

    try {
      this.reloadHtpasswd(false)
    }
    catch (err) {
      // Keep the users we have rather than locking everyone out over a half-written file
      this.monitoring.logger?.warn(`Monitoring: could not re-read the htpasswd file: ${(err as Error).message}`)
    }
  }

  private reloadHtpasswd(initial: boolean) {
    const credentials = this.monitoring.credentials as Extract<CredentialSource, { kind: 'htpasswd' }>
    this.lastReloadCheck = this.clock()

    const { mtimeMs } = statSync(credentials.path)
    if (mtimeMs === this.htpasswdMtime)
      return

    const { users, warnings } = parseHtpasswd(readFileSync(credentials.path, 'utf8'), credentials.path)
    warnings.forEach(warning => this.monitoring.logger?.warn(`Monitoring: ${warning}`))

    this.users = users
    this.htpasswdMtime = mtimeMs
    // Removed users and changed passwords must not stay logged in through the cache
    this.verified.clear()

    if (!initial) {
      this.monitoring.logger?.info(`Monitoring: reloaded ${credentials.path}, ${users.size} user${users.size === 1
        ? ''
        : 's'}`)
    }
  }
}
