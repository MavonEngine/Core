import type { PluginDatabase, PluginMigration } from '@mavonengine/core/Plugins/types'
import type { AnalyticsEvent, AnalyticsProvider, AnalyticsStats, StatsRange, StatsRow } from './types'

export const migrations: Record<string, PluginMigration> = {
  '001_create_analytics': {
    async up(db, { table }) {
      await db.schema
        .createTable(table('events'))
        .addColumn('id', 'varchar(36)', c => c.primaryKey())
        .addColumn('type', 'varchar(16)', c => c.notNull())
        .addColumn('name', 'varchar(64)')
        .addColumn('url', 'varchar(512)', c => c.notNull())
        .addColumn('hostname', 'varchar(255)')
        .addColumn('referrer', 'varchar(512)')
        .addColumn('title', 'varchar(512)')
        .addColumn('browser', 'varchar(32)')
        .addColumn('os', 'varchar(32)')
        .addColumn('device', 'varchar(16)')
        .addColumn('country', 'varchar(2)')
        .addColumn('language', 'varchar(35)')
        .addColumn('screen', 'varchar(16)')
        .addColumn('visitor', 'varchar(32)')
        .addColumn('session', 'varchar(32)')
        .addColumn('source', 'varchar(8)', c => c.notNull())
        .addColumn('data', 'text')
        .addColumn('created_at', 'varchar(32)', c => c.notNull())
        .execute()

      await db.schema
        .createIndex(`${table('events')}_created_at`)
        .on(table('events'))
        .columns(['created_at', 'type'])
        .execute()

      // Today's salt for visitor ids, the only row: yesterday's is deleted when the day changes
      await db.schema
        .createTable(table('salts'))
        .addColumn('day', 'varchar(10)', c => c.primaryKey())
        .addColumn('salt', 'varchar(64)', c => c.notNull())
        .execute()
    },
  },
  '002_create_players': {
    async up(db, { table }) {
      // The most players connected at once in each hour, named like `2026-12-06T15`. Only the number, not who
      await db.schema
        .createTable(table('players'))
        .addColumn('hour', 'varchar(13)', c => c.primaryKey())
        .addColumn('peak', 'integer', c => c.notNull())
        .execute()
    },
  },
}

const RANGES: Record<StatsRange, { ms: number, slotMs: number, slotChars: number }> = {
  '24h': { ms: 24 * 3_600_000, slotMs: 3_600_000, slotChars: 13 },
  '7d': { ms: 7 * 86_400_000, slotMs: 86_400_000, slotChars: 10 },
  '30d': { ms: 30 * 86_400_000, slotMs: 86_400_000, slotChars: 10 },
  '90d': { ms: 90 * 86_400_000, slotMs: 86_400_000, slotChars: 10 },
}

export function isRange(value: unknown): value is StatsRange {
  return typeof value === 'string' && value in RANGES
}

/** How many rows each top list of the stats has */
export const TOP = 10

/**
 * The time the stats of `range` cover: whole hours or days up to now, so the first bar of the chart isn't a part of
 * one. `slotChars` is how much of an ISO time names its slot
 */
export function statsWindow(range: StatsRange, now: number): { fromMs: number, from: string, to: string, slotMs: number, slotChars: number } {
  const { ms, slotMs, slotChars } = RANGES[range]
  const fromMs = Math.floor((now - ms) / slotMs) * slotMs + slotMs
  return {
    fromMs,
    from: new Date(fromMs).toISOString(),
    to: new Date(now).toISOString(),
    slotMs,
    slotChars,
  }
}

/** The hour player counts are kept under: `2026-12-06T15` */
export function hourOf(at: number): string {
  return new Date(at).toISOString().slice(0, 13)
}

/** What the events of one slot of the chart add up to */
export interface SlotCounts {
  pageviews: number
  visitors: number
  visits: number
  events: number
}

/** The chart's slots from `fromMs` to `now`, with the counts found for them */
export function fillSeries(fromMs: number, now: number, slotMs: number, slotChars: number, bySlot: Map<string, SlotCounts>, playersBySlot: Map<string, number>): AnalyticsStats['series'] {
  const series: AnalyticsStats['series'] = []
  for (let at = fromMs; at <= now; at += slotMs) {
    const iso = new Date(at).toISOString()
    const slot = iso.slice(0, slotChars)
    const row = bySlot.get(slot)
    series.push({
      at: iso,
      pageviews: Number(row?.pageviews ?? 0),
      visitors: Number(row?.visitors ?? 0),
      visits: Number(row?.visits ?? 0),
      events: Number(row?.events ?? 0),
      players: Number(playersBySlot.get(slot) ?? 0),
    })
  }
  return series
}

/** Where the plugin keeps events for its admin page and `stats()`: the database, or memory without one */
export interface EventStore {
  /** Shown on the admin page: `database` or `memory` */
  readonly kind: 'database' | 'memory'
  add(events: AnalyticsEvent[]): Promise<void>
  /** `count` players are connected now: kept when it is the most of this hour */
  addPlayers(count: number): Promise<void>
  /** Delete what is older than `days`. Returns how many */
  prune(days: number): Promise<number>
  stats(range?: StatsRange): Promise<AnalyticsStats>
}

/** Events kept in the plugin's own table, for its admin page and `stats()` */
export default class AnalyticsStore implements EventStore {
  readonly kind = 'database'

  constructor(private db: PluginDatabase, private table: string, private playersTable: string, private now: () => number = Date.now) {}

  async add(events: AnalyticsEvent[]): Promise<void> {
    if (!events.length)
      return
    await this.db.insertInto(this.table).values(events.map(event => ({
      id: event.id,
      type: event.type,
      name: event.name ?? null,
      url: event.url,
      hostname: event.hostname ?? null,
      referrer: event.referrer ?? null,
      title: event.title ?? null,
      browser: event.browser ?? null,
      os: event.os ?? null,
      device: event.device ?? null,
      country: event.country ?? null,
      language: event.language ?? null,
      screen: event.screen ?? null,
      visitor: event.visitorId ?? null,
      session: event.sessionId ?? null,
      source: event.source,
      data: event.data
        ? JSON.stringify(event.data)
        : null,
      created_at: event.at,
    }))).onConflict(oc => oc.column('id').doNothing()).execute()
  }

  async addPlayers(count: number): Promise<void> {
    await this.db.insertInto(this.playersTable)
      .values({
        hour: hourOf(this.now()),
        peak: count,
      })
      .onConflict(oc => oc.column('hour')
        .doUpdateSet({ peak: count })
        .where(`${this.playersTable}.peak`, '<', count))
      .execute()
  }

  /** Delete what is older than `days`. Returns how many events */
  async prune(days: number): Promise<number> {
    const beforeMs = this.now() - days * 86_400_000
    const before = new Date(beforeMs).toISOString()
    await this.db.deleteFrom(this.playersTable).where('hour', '<', hourOf(beforeMs)).execute()
    const result = await this.db.deleteFrom(this.table).where('created_at', '<', before).executeTakeFirst()
    return Number(result.numDeletedRows)
  }

  async stats(range: StatsRange = '7d'): Promise<AnalyticsStats> {
    const now = this.now()
    const { fromMs, from, to, slotMs, slotChars } = statsWindow(range, now)
    const inRange = () => this.db.selectFrom(this.table).where('created_at', '>=', from)

    const totals = await inRange()
      .select(eb => [
        eb.fn.count<number>(eb.case().when('type', '=', 'pageview').then(1).end()).as('pageviews'),
        eb.fn.count<number>(eb.case().when('type', '=', 'event').then(1).end()).as('events'),
        eb.fn.count<number>('visitor').distinct().as('visitors'),
        eb.fn.count<number>('session').distinct().as('visits'),
      ])
      .executeTakeFirst()

    // substr() is the same in SQLite, Postgres and MySQL
    const seriesRows = await inRange()
      .select(eb => [
        eb.fn<string>('substr', [
          'created_at',
          eb.lit(1),
          eb.lit(slotChars),
        ]).as('slot'),
        eb.fn.count<number>(eb.case().when('type', '=', 'pageview').then(1).end()).as('pageviews'),
        eb.fn.count<number>(eb.case().when('type', '=', 'event').then(1).end()).as('events'),
        eb.fn.count<number>('visitor').distinct().as('visitors'),
        eb.fn.count<number>('session').distinct().as('visits'),
      ])
      .groupBy(eb => eb.fn('substr', [
        'created_at',
        eb.lit(1),
        eb.lit(slotChars),
      ]))
      .execute() as (SlotCounts & { slot: string })[]

    const playerRows = await this.db.selectFrom(this.playersTable)
      .where('hour', '>=', hourOf(fromMs))
      .select(eb => [
        eb.fn<string>('substr', [
          'hour',
          eb.lit(1),
          eb.lit(slotChars),
        ]).as('slot'),
        eb.fn.max<number>('peak').as('players'),
      ])
      .groupBy(eb => eb.fn('substr', [
        'hour',
        eb.lit(1),
        eb.lit(slotChars),
      ]))
      .execute() as { slot: string, players: number }[]
    const series = fillSeries(
      fromMs,
      now,
      slotMs,
      slotChars,
      new Map(seriesRows.map(row => [row.slot, row])),
      new Map(playerRows.map(row => [
        row.slot,
        Number(row.players),
      ])),
    )

    const top = async (column: string, type?: 'pageview' | 'event', count: 'rows' | 'visitors' = 'rows'): Promise<StatsRow[]> => {
      let query = inRange().where(column, 'is not', null)
      if (type)
        query = query.where('type', '=', type)
      const rows = await query
        .select(eb => [
          eb.ref(column).as('value'),
          (count === 'visitors'
            ? eb.fn.count<number>('visitor').distinct()
            : eb.fn.countAll<number>()).as('count'),
        ])
        .groupBy(column)
        .orderBy('count', 'desc')
        .orderBy(column)
        .limit(TOP)
        .execute() as { value: string, count: number }[]
      return rows.map(row => ({
        value: String(row.value),
        count: Number(row.count),
      }))
    }

    const [pages, referrers, browsers, systems, devices, countries, eventNames] = await Promise.all([
      top('url', 'pageview'),
      top('referrer', 'pageview', 'visitors'),
      top('browser', 'pageview', 'visitors'),
      top('os', 'pageview', 'visitors'),
      top('device', 'pageview', 'visitors'),
      top('country', 'pageview', 'visitors'),
      top('name', 'event'),
    ])

    return {
      range,
      from,
      to,
      pageviews: Number(totals?.pageviews ?? 0),
      visitors: Number(totals?.visitors ?? 0),
      visits: Number(totals?.visits ?? 0),
      events: Number(totals?.events ?? 0),
      players: Math.max(0, ...series.map(slot => slot.players)),
      series,
      pages,
      referrers,
      browsers,
      systems,
      devices,
      countries,
      eventNames,
    }
  }
}

/** The plugin's own provider: events into its store, named after it. Not queued: it writes to the database the queue would, or to memory */
export function storeProvider(store: EventStore): AnalyticsProvider {
  return {
    name: store.kind,
    queued: false,
    collect: event => store.add([event]),
    collectBatch: events => store.add(events),
  }
}
