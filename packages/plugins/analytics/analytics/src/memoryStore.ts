import type { EventStore } from './store'
import type { AnalyticsEvent, AnalyticsStats, StatsRange, StatsRow } from './types'
import { fillSeries, hourOf, statsWindow, TOP } from './store'

/** What memory keeps of an event: the same as the database's table, so never the visitor's address or user agent */
type Kept = Omit<AnalyticsEvent, 'client'>

type TopColumn = 'url' | 'referrer' | 'browser' | 'os' | 'device' | 'country' | 'name'

/** The events this many back are dropped first once memory holds more. Default of `memoryEvents` */
export const MEMORY_EVENTS = 100_000

/**
 * Events kept in the server's memory when there is no database plugin, so the admin page and `stats()` still work
 * while developing. Gone when the server restarts; the oldest go first past `limit`.
 */
export default class MemoryStore implements EventStore {
  readonly kind = 'memory'
  /** Oldest first, as they came */
  private events: Kept[] = []
  private ids = new Set<string>()
  /** The most players connected at once, by hour */
  private players = new Map<string, number>()

  constructor(private limit = MEMORY_EVENTS, private now: () => number = Date.now) {}

  get size(): number {
    return this.events.length
  }

  async add(events: AnalyticsEvent[]): Promise<void> {
    for (const { client: _client, ...event } of events) {
      if (this.ids.has(event.id))
        continue
      this.ids.add(event.id)
      this.events.push(event)
    }
    const over = this.events.length - this.limit
    if (over > 0) {
      for (const dropped of this.events.splice(0, over))
        this.ids.delete(dropped.id)
    }
  }

  async addPlayers(count: number): Promise<void> {
    const hour = hourOf(this.now())
    this.players.set(hour, Math.max(count, this.players.get(hour) ?? 0))
  }

  async prune(days: number): Promise<number> {
    const beforeMs = this.now() - days * 86_400_000
    const before = new Date(beforeMs).toISOString()
    for (const hour of this.players.keys()) {
      if (hour < hourOf(beforeMs))
        this.players.delete(hour)
    }
    const kept = this.events.filter(event => event.at >= before)
    const deleted = this.events.length - kept.length
    if (deleted) {
      this.events = kept
      this.ids = new Set(kept.map(event => event.id))
    }
    return deleted
  }

  async stats(range: StatsRange = '7d'): Promise<AnalyticsStats> {
    const now = this.now()
    const { fromMs, from, to, slotMs, slotChars } = statsWindow(range, now)
    const inRange = this.events.filter(event => event.at >= from)
    const pageviews = inRange.filter(event => event.type === 'pageview')

    const bySlot = new Map<string, { pageviews: number, events: number, visitors: Set<string>, visits: Set<string> }>()
    for (const event of inRange) {
      const slot = event.at.slice(0, slotChars)
      let counts = bySlot.get(slot)
      if (!counts) {
        bySlot.set(slot, counts = {
          pageviews: 0,
          events: 0,
          visitors: new Set(),
          visits: new Set(),
        })
      }
      if (event.type === 'pageview')
        counts.pageviews++
      else
        counts.events++
      if (event.visitorId)
        counts.visitors.add(event.visitorId)
      if (event.sessionId)
        counts.visits.add(event.sessionId)
    }

    const playersBySlot = new Map<string, number>()
    for (const [hour, peak] of this.players) {
      const slot = hour.slice(0, slotChars)
      playersBySlot.set(slot, Math.max(peak, playersBySlot.get(slot) ?? 0))
    }
    const series = fillSeries(fromMs, now, slotMs, slotChars, new Map([...bySlot].map(([slot, counts]) => [
      slot,
      {
        pageviews: counts.pageviews,
        visitors: counts.visitors.size,
        visits: counts.visits.size,
        events: counts.events,
      },
    ])), playersBySlot)

    // Like the database's: a count of rows or of distinct visitors, most first, then by value
    const top = (column: TopColumn, events: Kept[], count: 'rows' | 'visitors' = 'rows'): StatsRow[] => {
      const groups = new Map<string, { rows: number, visitors: Set<string> }>()
      for (const event of events) {
        const value = event[column]
        if (value === undefined || value === null)
          continue
        let group = groups.get(value)
        if (!group) {
          groups.set(value, group = {
            rows: 0,
            visitors: new Set(),
          })
        }
        group.rows++
        if (event.visitorId)
          group.visitors.add(event.visitorId)
      }
      return [...groups]
        .map(([value, group]) => ({
          value,
          count: count === 'visitors'
            ? group.visitors.size
            : group.rows,
        }))
        .sort((a, b) => b.count - a.count || (a.value < b.value
          ? -1
          : a.value > b.value
            ? 1
            : 0))
        .slice(0, TOP)
    }

    const distinct = (key: 'visitorId' | 'sessionId') => new Set(inRange.map(event => event[key]).filter(Boolean)).size

    return {
      range,
      from,
      to,
      pageviews: pageviews.length,
      visitors: distinct('visitorId'),
      visits: distinct('sessionId'),
      events: inRange.length - pageviews.length,
      players: Math.max(0, ...series.map(slot => slot.players)),
      series,
      pages: top('url', pageviews),
      referrers: top('referrer', pageviews, 'visitors'),
      browsers: top('browser', pageviews, 'visitors'),
      systems: top('os', pageviews, 'visitors'),
      devices: top('device', pageviews, 'visitors'),
      countries: top('country', pageviews, 'visitors'),
      eventNames: top('name', inRange.filter(event => event.type === 'event')),
    }
  }
}
