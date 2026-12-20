import type { PluginDatabase } from '@mavonengine/core/Plugins/types'
import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'

/** How much of an address a provider gets: with the last part zeroed, all of it, or none */
export type IpMode = 'anonymized' | 'full' | 'none'

/**
 * The address with its host part zeroed: the last byte of IPv4, the last 80 bits of IPv6. Still good for the country,
 * no longer one household's. Empty for what isn't an address
 */
export function anonymizeIp(ip: string): string {
  const mapped = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4
    ? ip.slice(7)
    : ip
  const version = isIP(mapped)
  if (version === 4)
    return mapped.replace(/\.\d+$/, '.0')
  if (version !== 6)
    return ''
  // Expand `::` so the first three groups (48 bits) can be kept
  const [head, tail = ''] = mapped.split('::')
  const left = head
    ? head.split(':')
    : []
  const right = tail
    ? tail.split(':')
    : []
  const groups = mapped.includes('::')
    ? [
        ...left,
        ...Array.from({ length: 8 - left.length - right.length }).fill('0'),
        ...right,
      ]
    : left
  return `${groups.slice(0, 3).join(':')}::`
}

/** The address a provider gets in `ip` mode */
export function ipFor(mode: IpMode, ip: string): string | undefined {
  if (mode === 'none')
    return undefined
  return mode === 'full'
    ? ip
    : anonymizeIp(ip) || undefined
}

/** The UTC day of `time`, `2026-12-06`, which a salt is good for */
export function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

/**
 * The secret that makes visitor ids, a new one every UTC day. Yesterday's is deleted, so nobody, the server
 * included, can tell whether two days' visitors were the same person, nor work back from an id to an address.
 * Kept in the database when there is one, so a restart doesn't count everyone again; else in memory.
 */
export class DailySalt {
  private current?: { day: string, salt: string }
  private loading?: Promise<string>

  constructor(private db: PluginDatabase | undefined, private table: string, private now: () => number = Date.now) {}

  async get(): Promise<string> {
    const day = dayOf(this.now())
    if (this.current?.day === day)
      return this.current.salt
    this.loading ??= this.load(day).finally(() => this.loading = undefined)
    return this.loading
  }

  private async load(day: string): Promise<string> {
    let salt = randomBytes(32).toString('hex')
    if (this.db) {
      await this.db.deleteFrom(this.table).where('day', '<>', day).execute()
      const row = await this.db.selectFrom(this.table).select('salt').where('day', '=', day).executeTakeFirst() as { salt: string } | undefined
      if (row) {
        salt = row.salt
      }
      else {
        // Another server process may have made today's at the same time: whichever got in first wins
        await this.db.insertInto(this.table).values({ day, salt }).onConflict(oc => oc.column('day').doNothing()).execute()
        const stored = await this.db.selectFrom(this.table).select('salt').where('day', '=', day).executeTakeFirst() as { salt: string } | undefined
        salt = stored?.salt ?? salt
      }
    }
    this.current = { day, salt }
    return salt
  }
}

/** A visitor's id for today: a hash of the day's salt, the site, the address and the browser, never kept with them */
export function visitorId(salt: string, host: string, ip: string, userAgent: string): string {
  return createHash('sha256').update(`${salt}\n${host}\n${ip}\n${userAgent}`).digest('hex').slice(0, 32)
}

/** Most visitors whose session is remembered at once */
const MAX_SESSIONS = 50_000

/**
 * Visits: a visitor's events belong to one session until it went quiet for `timeoutMs`. In memory only: what it
 * holds is visitor ids, which mean nothing after the day.
 */
export class Sessions {
  private sessions = new Map<string, { id: string, lastSeen: number }>()

  constructor(private timeoutMs: number, private now: () => number = Date.now) {}

  of(visitor: string): string {
    const now = this.now()
    const known = this.sessions.get(visitor)
    if (known && now - known.lastSeen < this.timeoutMs) {
      known.lastSeen = now
      // To the end, so the oldest are dropped first
      this.sessions.delete(visitor)
      this.sessions.set(visitor, known)
      return known.id
    }
    this.sessions.delete(visitor)
    if (this.sessions.size >= MAX_SESSIONS)
      this.sweep(now)
    const session = {
      id: randomBytes(16).toString('hex'),
      lastSeen: now,
    }
    this.sessions.set(visitor, session)
    return session.id
  }

  private sweep(now: number) {
    for (const [visitor, session] of this.sessions) {
      if (now - session.lastSeen < this.timeoutMs)
        break
      this.sessions.delete(visitor)
    }
    if (this.sessions.size >= MAX_SESSIONS)
      this.sessions.delete(this.sessions.keys().next().value!)
  }

  clear() {
    this.sessions.clear()
  }
}
