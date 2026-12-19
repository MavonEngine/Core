import type { PluginDatabase, PluginMigration, PluginTable } from '@mavonengine/core/Plugins/types'
import type { FriendAction, FriendEntry, FriendError, Relation } from './protocol'

/*
 * Two tables:
 * - `relations`: what `account` is to `other`, at most one row per direction. A friend request is one row from who
 *   asked, a friendship one row each way, a block one row from who blocked
 * - `players`: the name of every account the server saw connect, to find accounts by name and to name those that
 *   aren't connected. It works with any auth plugin, since it only needs the identity a connection has
 *
 * Times are ISO strings, which sort like the times they are on every database.
 */

export type Kind = 'friend' | 'request' | 'block'

export const migrations: Record<string, PluginMigration> = {
  '001_create_friends': {
    async up(db, { table }) {
      await db.schema
        .createTable(table('relations'))
        .addColumn('account', 'varchar(255)', c => c.notNull())
        .addColumn('other', 'varchar(255)', c => c.notNull())
        .addColumn('kind', 'varchar(16)', c => c.notNull())
        .addColumn('created_at', 'varchar(32)', c => c.notNull())
        .addPrimaryKeyConstraint(`${table('relations')}_pk`, ['account', 'other'])
        .execute()

      // Requests are also read from the side they were sent to
      await db.schema
        .createIndex(`${table('relations')}_other`)
        .on(table('relations'))
        .columns(['other', 'kind'])
        .execute()

      await db.schema
        .createTable(table('players'))
        .addColumn('id', 'varchar(255)', c => c.primaryKey())
        .addColumn('name', 'varchar(255)', c => c.notNull())
        // The name in lower case, to find it whatever its case
        .addColumn('name_key', 'varchar(255)', c => c.notNull())
        .addColumn('guest', 'integer', c => c.notNull().defaultTo(0))
        .addColumn('seen_at', 'varchar(32)', c => c.notNull())
        .execute()

      await db.schema
        .createIndex(`${table('players')}_name`)
        .on(table('players'))
        .column('name_key')
        .execute()
    },
  },
}

interface RelationRow {
  account: string
  other: string
  kind: Kind
  created_at: string
}

interface PlayerRow {
  id: string
  name: string
  name_key: string
  guest: number
  seen_at: string
}

/** The database with `Row` rows in its tables, as core's `pluginTable()` has it (not imported: older cores lack it) */
const rowsOf = <Row>(db: PluginDatabase) => db as unknown as PluginTable<Row>

/** An account the server saw connect */
export interface KnownPlayer {
  id: string
  name: string
  guest: boolean
  /** ISO time it last connected */
  seenAt: string
}

export interface Limits {
  /** Most friends an account has */
  maxFriends: number
  /** Most requests an account has waiting, sent and received each */
  maxRequests: number
  /** Most accounts an account blocks */
  maxBlocked: number
}

export type Outcome = { ok: true } | { ok: false, error: FriendError }

const OK: Outcome = { ok: true }

function refuse(error: FriendError): Outcome {
  return { ok: false, error }
}

export function nameKey(name: string): string {
  return name.trim().toLowerCase()
}

function player(row: PlayerRow): KnownPlayer {
  return {
    id: row.id,
    name: row.name,
    guest: !!row.guest,
    seenAt: row.seen_at,
  }
}

const RELATIONS: Record<Kind, Relation> = {
  friend: 'friend',
  request: 'outgoing',
  block: 'blocked',
}

export default class FriendStore {
  constructor(private db: PluginDatabase, private relations: string, private players: string) {}

  /** Remember the name an account connected with */
  async seen(id: string, name: string, guest: boolean): Promise<void> {
    const values = {
      name,
      name_key: nameKey(name),
      guest: Number(guest),
      seen_at: new Date().toISOString(),
    }
    const updated = await rowsOf<PlayerRow>(this.db).updateTable(this.players).set(values).where('id', '=', id).executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0)
      await rowsOf<PlayerRow>(this.db).insertInto(this.players).values({ id, ...values }).execute()
  }

  async player(id: string): Promise<KnownPlayer | undefined> {
    const row = await rowsOf<PlayerRow>(this.db).selectFrom(this.players).selectAll().where('id', '=', id).executeTakeFirst()
    return row && player(row)
  }

  /** The accounts that go by `name`, whatever its case: at most two, which is enough to tell the name isn't one account's */
  async playersNamed(name: string): Promise<KnownPlayer[]> {
    const rows = await rowsOf<PlayerRow>(this.db).selectFrom(this.players).selectAll().where('name_key', '=', nameKey(name)).limit(2).execute()
    return rows.map(player)
  }

  private async names(ids: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    // In parts, so a long list stays within the parameters one query may have
    for (let at = 0; at < ids.length; at += 200) {
      const rows = await rowsOf<PlayerRow>(this.db).selectFrom(this.players).select(['id', 'name']).where('id', 'in', ids.slice(at, at + 200)).execute()
      for (const row of rows)
        names.set(row.id, row.name)
    }
    return names
  }

  /** What every other account is to `account`: its friends, the requests to and from it, and who it blocked */
  async entries(account: string): Promise<FriendEntry[]> {
    const own = await rowsOf<RelationRow>(this.db).selectFrom(this.relations).selectAll().where('account', '=', account).execute()
    const incoming = await rowsOf<RelationRow>(this.db).selectFrom(this.relations).selectAll().where('other', '=', account).where('kind', '=', 'request').execute()
    const names = await this.names([
      ...own.map(row => row.other),
      ...incoming.map(row => row.account),
    ])

    const entries = new Map<string, FriendEntry>()
    // A request from someone this account blocked can't exist, so an own row always wins
    for (const row of incoming) {
      entries.set(row.account, {
        id: row.account,
        name: names.get(row.account) ?? row.account,
        relation: 'incoming',
        online: false,
        since: row.created_at,
      })
    }
    for (const row of own) {
      entries.set(row.other, {
        id: row.other,
        name: names.get(row.other) ?? row.other,
        relation: RELATIONS[row.kind],
        online: false,
        since: row.created_at,
      })
    }
    return [
      ...entries.values(),
    ]
  }

  /** What `other` is to `account`, undefined for nothing */
  async entry(account: string, other: string): Promise<FriendEntry | undefined> {
    const rows = await this.pair(this.db, account, other)
    const own = rows.find(row => row.account === account)
    const theirs = rows.find(row => row.account === other)
    const row = own ?? (theirs?.kind === 'request'
      ? theirs
      : undefined)
    if (!row)
      return undefined
    return {
      id: other,
      name: (await this.player(other))?.name ?? other,
      relation: row === own
        ? RELATIONS[row.kind]
        : 'incoming',
      online: false,
      since: row.created_at,
    }
  }

  async areFriends(a: string, b: string): Promise<boolean> {
    return (await this.kind(this.db, a, b)) === 'friend'
  }

  /** Whether `account` blocked `other` */
  async hasBlocked(account: string, other: string): Promise<boolean> {
    return (await this.kind(this.db, account, other)) === 'block'
  }

  async friendsOf(account: string): Promise<string[]> {
    const rows = await rowsOf<RelationRow>(this.db).selectFrom(this.relations).select('other').where('account', '=', account).where('kind', '=', 'friend').execute()
    return rows.map(row => row.other)
  }

  /**
   * Do what `account` asks about `other`, or say why not. All in one transaction, so two requests crossing each
   * other end as one friendship and never as half of one
   */
  async act(action: FriendAction, account: string, other: string, limits: Limits): Promise<Outcome> {
    if (account === other)
      return refuse('self')

    return this.db.transaction().execute(async (tx): Promise<Outcome> => {
      const mine = await this.kind(tx, account, other)
      const theirs = await this.kind(tx, other, account)

      const befriend = async (): Promise<Outcome> => {
        if (await this.count(tx, 'account', account, 'friend') >= limits.maxFriends)
          return refuse('limit')
        // Not told apart from a block, so a full friend list doesn't say more than "not now"
        if (await this.count(tx, 'account', other, 'friend') >= limits.maxFriends)
          return refuse('unavailable')
        await this.remove(tx, other, account)
        await this.remove(tx, account, other)
        const created_at = new Date().toISOString()
        await rowsOf<RelationRow>(tx).insertInto(this.relations).values([
          {
            account,
            other,
            kind: 'friend',
            created_at,
          },
          {
            account: other,
            other: account,
            kind: 'friend',
            created_at,
          },
        ]).execute()
        return OK
      }

      switch (action) {
        case 'request': {
          if (mine === 'block')
            return refuse('blocked')
          if (theirs === 'block')
            return refuse('unavailable')
          if (mine === 'friend')
            return refuse('already-friends')
          if (mine === 'request')
            return refuse('already-requested')
          // They asked first: asking back is saying yes
          if (theirs === 'request')
            return befriend()
          if (await this.count(tx, 'account', account, 'request') >= limits.maxRequests)
            return refuse('limit')
          if (await this.count(tx, 'other', other, 'request') >= limits.maxRequests)
            return refuse('unavailable')
          await this.insert(tx, account, other, 'request')
          return OK
        }
        case 'accept':
          return theirs === 'request' && mine !== 'block'
            ? befriend()
            : refuse('no-request')
        case 'decline':
          if (theirs !== 'request')
            return refuse('no-request')
          await this.remove(tx, other, account)
          return OK
        case 'cancel':
          if (mine !== 'request')
            return refuse('no-request')
          await this.remove(tx, account, other)
          return OK
        case 'remove':
          if (mine !== 'friend')
            return refuse('not-friends')
          await this.remove(tx, account, other)
          await this.remove(tx, other, account)
          return OK
        case 'block':
          if (mine === 'block')
            return OK
          if (await this.count(tx, 'account', account, 'block') >= limits.maxBlocked)
            return refuse('limit')
          await this.remove(tx, account, other)
          // Their friendship or request ends with it, a block of their own stays theirs
          if (theirs !== 'block')
            await this.remove(tx, other, account)
          await this.insert(tx, account, other, 'block')
          return OK
        case 'unblock':
          if (mine !== 'block')
            return refuse('not-blocked')
          await this.remove(tx, account, other)
          return OK
        default:
          return refuse('invalid')
      }
    })
  }

  /** Delete everything about an account, e.g. when it is deleted. Returns the accounts it was something to */
  async forget(account: string): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      const rows = await rowsOf<RelationRow>(tx).selectFrom(this.relations).select(['account', 'other']).where(eb => eb.or([
        eb('account', '=', account),
        eb('other', '=', account),
      ])).execute()
      await rowsOf<RelationRow>(tx).deleteFrom(this.relations).where(eb => eb.or([
        eb('account', '=', account),
        eb('other', '=', account),
      ])).execute()
      await rowsOf<PlayerRow>(tx).deleteFrom(this.players).where('id', '=', account).execute()
      return [
        ...new Set(rows.map(row => row.account === account
          ? row.other
          : row.account)),
      ]
    })
  }

  private async pair(db: PluginDatabase, a: string, b: string): Promise<RelationRow[]> {
    return await rowsOf<RelationRow>(db).selectFrom(this.relations).selectAll().where(eb => eb.or([
      eb.and([
        eb('account', '=', a),
        eb('other', '=', b),
      ]),
      eb.and([
        eb('account', '=', b),
        eb('other', '=', a),
      ]),
    ])).execute()
  }

  private async kind(db: PluginDatabase, account: string, other: string): Promise<Kind | undefined> {
    const row = await rowsOf<RelationRow>(db).selectFrom(this.relations).select('kind').where('account', '=', account).where('other', '=', other).executeTakeFirst()
    return row?.kind
  }

  private async count(db: PluginDatabase, column: 'account' | 'other', id: string, kind: Kind): Promise<number> {
    const row = await rowsOf<RelationRow>(db).selectFrom(this.relations).select(eb => eb.fn.countAll().as('count')).where(column, '=', id).where('kind', '=', kind).executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  private async insert(db: PluginDatabase, account: string, other: string, kind: Kind): Promise<void> {
    await rowsOf<RelationRow>(db).insertInto(this.relations).values({
      account,
      other,
      kind,
      created_at: new Date().toISOString(),
    }).execute()
  }

  private async remove(db: PluginDatabase, account: string, other: string): Promise<void> {
    await rowsOf<RelationRow>(db).deleteFrom(this.relations).where('account', '=', account).where('other', '=', other).execute()
  }
}
