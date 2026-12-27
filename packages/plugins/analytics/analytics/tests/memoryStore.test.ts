import type { AnalyticsEvent } from '../src/types'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import { describe, expect, it } from 'vitest'
import MemoryStore from '../src/memoryStore'
import AnalyticsStore, { migrations } from '../src/store'
import { memoryDb } from './memoryDb'

const PKG = '@mavonengine/analytics'
const NOW = Date.parse('2026-12-06T15:30:00.000Z')
const HOUR = 3_600_000

let next = 0
function event(overrides: Partial<AnalyticsEvent> & { ago?: number } = {}): AnalyticsEvent {
  const { ago = 0, ...rest } = overrides
  return {
    id: `e${next++}`,
    type: 'pageview',
    url: '/',
    source: 'client',
    at: new Date(NOW - ago).toISOString(),
    ...rest,
  }
}

const EVENTS: AnalyticsEvent[] = [
  event({
    visitorId: 'a',
    sessionId: 's1',
    referrer: 'https://news.example.com',
    browser: 'Chrome',
    os: 'Windows',
    device: 'desktop',
    country: 'IE',
  }),
  event({
    visitorId: 'a',
    sessionId: 's1',
    url: '/shop',
    browser: 'Chrome',
    os: 'Windows',
    device: 'desktop',
    ago: 2 * HOUR,
  }),
  event({
    visitorId: 'b',
    sessionId: 's2',
    url: '/shop',
    browser: 'Safari',
    os: 'iOS',
    device: 'mobile',
    country: 'DE',
    ago: 5 * HOUR,
  }),
  event({
    visitorId: 'c',
    sessionId: 's3',
    referrer: 'https://news.example.com',
    browser: 'Firefox',
    os: 'Linux',
    device: 'desktop',
    ago: 3 * 86_400_000,
  }),
  event({
    type: 'event',
    name: 'buy',
    url: '/shop',
    visitorId: 'a',
    sessionId: 's1',
    ago: HOUR,
  }),
  event({
    type: 'event',
    name: 'buy',
    url: '/shop',
    visitorId: 'b',
    sessionId: 's2',
    ago: 4 * HOUR,
  }),
  event({
    type: 'event',
    name: 'jump',
    url: '/',
    source: 'server',
    ago: 6 * 86_400_000,
  }),
  // Outside every range but 90 days
  event({
    visitorId: 'd',
    sessionId: 's4',
    url: '/old',
    ago: 40 * 86_400_000,
  }),
]

describe('the memory store', () => {
  it('counts like the database', async () => {
    const db = memoryDb()
    await runPluginMigrations(db, PKG, migrations)
    const database = new AnalyticsStore(db, tableName(PKG, 'events'), tableName(PKG, 'players'), () => NOW)
    const memory = new MemoryStore(100, () => NOW)
    await database.add(EVENTS)
    await memory.add(EVENTS)

    for (const range of ['24h', '7d', '30d', '90d'] as const)
      expect(await memory.stats(range)).toEqual(await database.stats(range))
    await db.destroy()
  })

  it('keeps the most players of each hour, like the database', async () => {
    const db = memoryDb()
    await runPluginMigrations(db, PKG, migrations)
    let now = NOW
    const stores = [
      new AnalyticsStore(db, tableName(PKG, 'events'), tableName(PKG, 'players'), () => now),
      new MemoryStore(100, () => now),
    ]
    for (const store of stores) {
      for (const [ago, count] of [
        [40 * 24, 9],
        [2, 4],
        [0, 2],
        [0, 5],
        [0, 3],
      ]) {
        now = NOW - ago * HOUR
        await store.addPlayers(count)
      }
      now = NOW
      const day = await store.stats('24h')
      expect(day.players).toBe(5)
      expect(day.series.slice(-3).map(slot => slot.players)).toEqual([4, 0, 5])
      expect((await store.stats('7d')).series.at(-1)!.players).toBe(5)
      expect((await store.stats('90d')).players).toBe(9)
      await store.prune(30)
      expect((await store.stats('90d')).players).toBe(5)
    }
    await db.destroy()
  })

  it('keeps no addresses or user agents', async () => {
    const memory = new MemoryStore(100, () => NOW)
    await memory.add([
      event({
        client: { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 Chrome/131' },
      }),
    ])
    expect(JSON.stringify(memory['events'])).not.toContain('203.0.113')
  })

  it('keeps an event once', async () => {
    const memory = new MemoryStore(100, () => NOW)
    const once = event()
    await memory.add([once])
    await memory.add([once])
    expect(memory.size).toBe(1)
  })

  it('drops the oldest past its limit', async () => {
    const memory = new MemoryStore(2, () => NOW)
    await memory.add([
      event({ url: '/1' }),
      event({ url: '/2' }),
      event({ url: '/3' }),
    ])
    expect(memory.size).toBe(2)
    expect((await memory.stats('24h')).pages.map(row => row.value)).toEqual(['/2', '/3'])
  })

  it('deletes events past retention', async () => {
    const memory = new MemoryStore(100, () => NOW)
    await memory.add([
      event({ ago: 40 * 86_400_000 }),
      event(),
    ])
    expect(await memory.prune(30)).toBe(1)
    expect(memory.size).toBe(1)
    expect(await memory.prune(30)).toBe(0)
  })
})
