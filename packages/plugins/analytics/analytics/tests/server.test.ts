import type { ServerChannel } from '@geckos.io/server'
import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type GameObject from '@mavonengine/core/World/GameObject'
import type { AddressInfo } from 'node:net'
import type { AnalyticsEvent, AnalyticsProvider } from '../src/server'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import Queue from '@mavonengine/core/Queue/Queue'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { analytics, DELIVER_JOB, parseOptions, readEvent } from '../src/server'
import { memoryDb } from './memoryDb'

const PKG = '@mavonengine/analytics'
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()))
})

/** A provider that keeps what it gets, and fails while `failing` is set */
function recorder(overrides: Partial<AnalyticsProvider> = {}) {
  const events: AnalyticsEvent[] = []
  const state = { failing: false }
  const provider: AnalyticsProvider = {
    name: 'recorder',
    collect: (event) => {
      if (state.failing)
        throw new Error('down')
      events.push(event)
    },
    ...overrides,
  }
  return { provider, events, state }
}

async function started(options: Record<string, unknown> = {}, { database = true } = {}) {
  const db = database
    ? memoryDb()
    : undefined
  if (db)
    await runPluginMigrations(db, PKG, plugin.migrations)
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const queue = new Queue(null, { pollIntervalMs: 5 })
  const server = {}
  const ctx = {
    package: PKG,
    options: { flushMs: 0, ...options },
    server,
    logger,
    db,
    queue,
    appUrl: 'https://mygame.example',
    table: (name: string) => tableName(PKG, name),
  } as unknown as ServerPluginContext
  const api = plugin.api(ctx)
  plugin.setup(ctx)
  queue.start()

  const app = express()
  app.set('trust proxy', true)
  plugin.http(app, ctx)
  const listening = app.listen(0)
  await new Promise(resolve => listening.once('listening', resolve))
  const base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}/api/analytics`
  closers.push(async () => {
    await plugin.destroy(ctx)
    await queue.stop()
    await new Promise(resolve => listening.close(resolve))
    await db?.destroy()
  })

  const send = (events: unknown[], { ip = '203.0.113.7', userAgent = CHROME, headers = {} as Record<string, string> } = {}) => fetch(`${base}/collect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': userAgent,
      'X-Forwarded-For': ip,
      ...headers,
    },
    body: JSON.stringify({ events }),
  })
  return {
    api,
    ctx,
    db,
    queue,
    logger,
    send,
    server,
  }
}

function until(check: () => boolean) {
  return vi.waitFor(() => {
    if (!check())
      throw new Error('not yet')
  }, { timeout: 2000, interval: 5 })
}

describe('collecting', () => {
  it('cleans what the browser sends before any provider sees it', async () => {
    const { api, send } = await started()
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)

    const res = await send([
      {
        type: 'pageview',
        url: '/play?utm_source=reddit&token=secret&email=a@b.c#lobby',
        referrer: 'https://news.example.com/some/thread?id=42',
        title: 'My Game',
        screen: '1920x1080',
        language: 'en-US',
      },
    ])

    expect(res.status).toBe(204)
    await until(() => events.length === 1)
    expect(events[0]).toMatchObject({
      type: 'pageview',
      url: '/play?utm_source=reddit',
      referrer: 'https://news.example.com',
      hostname: 'mygame.example',
      title: 'My Game',
      screen: '1920x1080',
      language: 'en-US',
      browser: 'Chrome',
      os: 'Windows',
      device: 'desktop',
      source: 'client',
    })
    expect(events[0].visitorId).toMatch(/^[0-9a-f]{32}$/)
    expect(events[0].client).toBeUndefined()
    expect(JSON.stringify(events[0])).not.toContain('203.0.113')
  })

  it('tells visitors apart, and keeps one visitor in one visit', async () => {
    const { api, send } = await started()
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)

    await send([
      { type: 'pageview', url: '/' },
    ])
    await send([
      { type: 'pageview', url: '/shop' },
    ])
    await send([
      { type: 'pageview', url: '/' },
    ], { ip: '198.51.100.1', userAgent: IPHONE })
    await until(() => events.length === 3)

    expect(events[0].visitorId).toBe(events[1].visitorId)
    expect(events[0].sessionId).toBe(events[1].sessionId)
    expect(events[2].visitorId).not.toBe(events[0].visitorId)
    expect(events[2]).toMatchObject({ browser: 'Safari', os: 'iOS', device: 'mobile' })
  })

  it('drops Do Not Track, Global Privacy Control and bots, answering the same', async () => {
    const { api, send } = await started()
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)

    expect((await send([
      { type: 'pageview', url: '/' },
    ], {
      headers: { DNT: '1' },
    })).status).toBe(204)
    expect((await send([
      { type: 'pageview', url: '/' },
    ], {
      headers: { 'Sec-GPC': '1' },
    })).status).toBe(204)
    expect((await send([
      { type: 'pageview', url: '/' },
    ], { userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)' })).status).toBe(204)
    await send([
      { type: 'pageview', url: '/counted' },
    ])
    await until(() => events.length === 1)
    expect(events[0].url).toBe('/counted')
  })

  it('takes Do Not Track requests when told not to respect it', async () => {
    const { api, send } = await started({ respectDoNotTrack: false })
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ], {
      headers: { DNT: '1' },
    })
    await until(() => events.length === 1)
  })

  it('drops requests beyond the limit per address', async () => {
    const { api, send } = await started({ requestsPerMinute: 2 })
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)
    for (let i = 0; i < 4; i++) {
      await send([
        { type: 'pageview', url: `/${i}` },
      ])
    }
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(events.map(event => event.url)).toEqual(['/0', '/1'])
  })

  it('reads the country from a CDN header', async () => {
    const { api, send } = await started()
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ], {
      headers: { 'CF-IPCountry': 'ie' },
    })
    await until(() => events.length === 1)
    expect(events[0].country).toBe('IE')
  })
})

describe('readEvent', () => {
  it('turns away what isn\'t an event', () => {
    expect(readEvent(null, [])).toBeUndefined()
    expect(readEvent({ type: 'click', url: '/' }, [])).toBeUndefined()
    expect(readEvent({ type: 'event', url: '/' }, [])).toBeUndefined()
    expect(readEvent({ type: 'pageview' }, [])).toBeUndefined()
  })

  it('keeps an event\'s data flat and short', () => {
    const event = readEvent({
      type: 'event',
      name: 'level_complete',
      url: '/',
      data: {
        level: 3,
        hard: true,
        none: null,
        nested: { a: 1 },
        list: [1],
        long: 'x'.repeat(500),
      },
    }, [])
    expect(event?.data).toEqual({
      level: 3,
      hard: true,
      none: null,
      long: 'x'.repeat(200),
    })
  })
})

describe('providers', () => {
  it('hands queued providers batches on the queue, and keeps the full address out of them', async () => {
    const { api, send } = await started({ ip: 'full' })
    const { provider, events } = recorder({ wantsClient: true, collectBatch: undefined })
    const batches: AnalyticsEvent[][] = []
    provider.collectBatch = async (batch) => {
      batches.push(batch)
    }
    api.useProvider(provider)

    await send([
      { type: 'pageview', url: '/' },
      { type: 'event', name: 'start', url: '/' },
    ])
    await until(() => batches.length === 1)
    expect(batches[0]).toHaveLength(2)
    expect(batches[0][0].client).toEqual({ ip: '203.0.113.0', userAgent: CHROME })
    expect(events).toHaveLength(0)
  })

  it('gives a provider that isn\'t queued the full address when asked to', async () => {
    const { api, send } = await started({ ip: 'full' })
    const { provider, events } = recorder({ queued: false, wantsClient: true })
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ])
    await until(() => events.length === 1)
    expect(events[0].client?.ip).toBe('203.0.113.7')
  })

  it('gives no address with ip none', async () => {
    const { api, send } = await started({ ip: 'none' })
    const { provider, events } = recorder({ queued: false, wantsClient: true })
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ])
    await until(() => events.length === 1)
    expect(events[0].client).toEqual({ ip: undefined, userAgent: CHROME })
  })

  it('tries a failing queued provider again, and forgets the batch once it gave up', async () => {
    const { api, send, queue } = await started()
    const { provider, events, state } = recorder({ tries: 2, backoffMs: 5 })
    state.failing = true
    api.useProvider(provider)

    await send([
      { type: 'pageview', url: '/' },
    ])
    await until(() => queue.counters.failed === 1)
    expect(await queue.failed()).toEqual([])
    expect(events).toHaveLength(0)
  })

  it('keeps a failed batch with keepFailed', async () => {
    const { api, send, queue } = await started({ keepFailed: true })
    const { provider, state } = recorder({ tries: 1 })
    state.failing = true
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ])
    await until(() => queue.counters.failed === 1)
    await until(() => true)
    const failed = await queue.failed()
    expect(failed.map(job => job.name)).toEqual([DELIVER_JOB])
  })

  it('delivers once a failing provider is back', async () => {
    const { api, send } = await started()
    const { provider, events, state } = recorder({ tries: 3, backoffMs: 20 })
    state.failing = true
    api.useProvider(provider)
    await send([
      { type: 'pageview', url: '/' },
    ])
    await new Promise(resolve => setTimeout(resolve, 10))
    state.failing = false
    await until(() => events.length === 1)
  })

  it('replaces a provider of the same name, closing the one before', async () => {
    const { api } = await started({ store: false }, { database: false })
    const close = vi.fn()
    api.useProvider({
      name: 'x',
      collect: () => {},
      close,
    })
    api.useProvider({
      name: 'x',
      collect: () => {},
    })
    await until(() => close.mock.calls.length === 1)
    expect(api.providers).toEqual(['x'])
    expect(api.removeProvider('x')).toBe(true)
    expect(api.providers).toEqual([])
  })

  it('tracks events of the server, without a visitor', async () => {
    const { api, server } = await started()
    const { provider, events } = recorder({ queued: false })
    api.useProvider(provider)
    analytics(server)!.track('match_finished', { mode: 'duel' })
    await until(() => events.length === 1)
    expect(events[0]).toMatchObject({
      type: 'event',
      name: 'match_finished',
      data: { mode: 'duel' },
      source: 'server',
      hostname: 'mygame.example',
    })
    expect(events[0].visitorId).toBeUndefined()
    expect(() => api.track('')).toThrow()
  })
})

describe('the database', () => {
  it('keeps events and counts them', async () => {
    const { api, send } = await started()
    expect(api.providers).toEqual(['database'])

    await send([
      { type: 'pageview', url: '/', referrer: 'https://news.example.com/x' },
    ])
    await send([
      { type: 'pageview', url: '/shop' },
      {
        type: 'event',
        name: 'buy',
        url: '/shop',
        data: { item: 'sword' },
      },
    ])
    await send([
      { type: 'pageview', url: '/' },
    ], {
      ip: '198.51.100.1',
      userAgent: IPHONE,
      headers: { 'CF-IPCountry': 'DE' },
    })

    await until(() => true)
    await vi.waitFor(async () => {
      expect((await api.stats('24h'))!.pageviews).toBe(3)
    })
    const stats = (await api.stats('24h'))!
    expect(stats).toMatchObject({
      pageviews: 3,
      visitors: 2,
      visits: 2,
      events: 1,
    })
    expect(stats.pages).toEqual([
      { value: '/', count: 2 },
      { value: '/shop', count: 1 },
    ])
    expect(stats.referrers).toEqual([
      { value: 'https://news.example.com', count: 1 },
    ])
    expect(stats.eventNames).toEqual([
      { value: 'buy', count: 1 },
    ])
    expect(stats.countries).toEqual([
      { value: 'DE', count: 1 },
    ])
    expect(stats.devices).toEqual([
      { value: 'desktop', count: 1 },
      { value: 'mobile', count: 1 },
    ])
    expect(stats.series).toHaveLength(24)
    expect(stats.series.reduce((sum, slot) => sum + slot.pageviews, 0)).toBe(3)
  })

  it('keeps one salt, today\'s, and no addresses', async () => {
    const { send, db, api } = await started()
    await send([
      { type: 'pageview', url: '/' },
    ])
    await vi.waitFor(async () => {
      expect((await api.stats('24h'))!.pageviews).toBe(1)
    })
    const salts = await db!.selectFrom(tableName(PKG, 'salts')).selectAll().execute()
    expect(salts).toHaveLength(1)
    expect(salts[0].day).toBe(new Date().toISOString().slice(0, 10))
    const rows = await db!.selectFrom(tableName(PKG, 'events')).selectAll().execute()
    expect(JSON.stringify(rows)).not.toContain('203.0.113')
    expect(JSON.stringify(rows)).not.toContain('Chrome/131')
  })

  it('deletes events past retention', async () => {
    const { db, api } = await started({ retentionDays: 30 })
    await db!.insertInto(tableName(PKG, 'events')).values({
      id: 'old',
      type: 'pageview',
      url: '/',
      source: 'client',
      created_at: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    }).execute()
    // The pruner runs on setup and hourly: run a second server's setup on the same database
    const ctx = {
      package: PKG,
      options: { retentionDays: 30 },
      server: {},
      logger: null,
      db,
      queue: new Queue(),
      table: (name: string) => tableName(PKG, name),
    } as unknown as ServerPluginContext
    plugin.api(ctx)
    plugin.setup(ctx)
    await vi.waitFor(async () => {
      expect(await db!.selectFrom(tableName(PKG, 'events')).selectAll().execute()).toEqual([])
    })
    await plugin.destroy(ctx)
    expect(api.providers).toEqual(['database'])
  })

  it('keeps nothing with store off', async () => {
    const { api } = await started({ store: false })
    expect(api.providers).toEqual([])
    expect(await api.stats()).toBeUndefined()
  })
})

describe('connected players', () => {
  it.each([true, false])('counts those connected when one joins, without bots and leavers (database: %s)', async (database) => {
    const { api, ctx, server } = await started({}, { database })
    const players: { channel?: object, garbageCollect: boolean }[] = [
      { channel: {}, garbageCollect: false },
      { channel: {}, garbageCollect: false },
      { channel: {}, garbageCollect: true },
      { garbageCollect: false },
    ]
    Object.assign(server, {
      game: {
        world: { players },
      },
    })
    const join = () => plugin.onConnection({} as ServerChannel, {} as GameObject, ctx)
    join()
    await vi.waitFor(async () => {
      expect((await api.stats('24h'))!.players).toBe(2)
    })

    // Fewer later doesn't lower the hour's peak
    players.splice(0, 1)
    join()
    expect((await api.stats('24h'))!.players).toBe(2)
  })
})

describe('without a database', () => {
  it('keeps events in memory and counts them', async () => {
    const { api, send, logger } = await started({}, { database: false })
    expect(api.providers).toEqual(['memory'])
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('in memory'))

    await send([
      { type: 'pageview', url: '/' },
      { type: 'event', name: 'jump', url: '/' },
    ])
    await vi.waitFor(async () => {
      expect((await api.stats('24h'))!.pageviews).toBe(1)
    })
    expect(await api.stats('24h')).toMatchObject({
      pageviews: 1,
      events: 1,
      visitors: 1,
      visits: 1,
      pages: [
        { value: '/', count: 1 },
      ],
      eventNames: [
        { value: 'jump', count: 1 },
      ],
    })
  })

  it('keeps nothing with store off', async () => {
    const { api } = await started({ store: false }, { database: false })
    expect(api.providers).toEqual([])
    expect(await api.stats()).toBeUndefined()
  })
})

describe('parseOptions', () => {
  it('has privacy-first defaults', () => {
    expect(parseOptions()).toMatchObject({
      path: '/api/analytics',
      store: true,
      retentionDays: 365,
      sessionMinutes: 30,
      respectDoNotTrack: true,
      ip: 'anonymized',
      keepFailed: false,
    })
    expect(parseOptions({ ip: 'everything' }).ip).toBe('anonymized')
  })
})
