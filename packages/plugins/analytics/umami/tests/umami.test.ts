import type { AnalyticsEvent } from '@mavonengine/analytics/server'
import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { AddressInfo } from 'node:net'
import analyticsPlugin from '@mavonengine/analytics/server'
import Queue from '@mavonengine/core/Queue/Queue'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { parseOptions, toUmami, UMAMI_CLOUD_URL, umamiProvider, USER_AGENT } from '../src/index'

const WEBSITE = '5f3a8c1e-1234-4abc-9def-0123456789ab'
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()))
})

function event(overrides: Partial<AnalyticsEvent> = {}): AnalyticsEvent {
  return {
    id: 'e1',
    type: 'pageview',
    url: '/play?utm_source=x',
    hostname: 'mygame.example',
    referrer: 'https://news.example.com',
    title: 'My Game',
    screen: '1920x1080',
    language: 'en-US',
    visitorId: 'a'.repeat(32),
    sessionId: 'b'.repeat(32),
    source: 'client',
    at: '2026-12-06T12:00:00.000Z',
    client: { ip: '203.0.113.0', userAgent: CHROME },
    ...overrides,
  }
}

/** What the plugin sends Umami, one per event */
interface UmamiItem { payload: { url: string, id?: string } & Record<string, unknown> }

/** A stand-in for Umami: keeps what it is sent */
async function fakeUmami(status = 200) {
  const requests: { path: string, userAgent?: string, body: UmamiItem[] }[] = []
  const app = express()
  app.use(express.json())
  app.post(['/api/send', '/api/batch'], (req, res) => {
    const body = req.body as UmamiItem[]
    requests.push({ path: req.path, userAgent: req.headers['user-agent'], body })
    res.status(status).json(req.path === '/api/batch'
      ? { size: body.length, processed: body.length, errors: 0 }
      : { sessionId: 'x' })
  })
  const listening = app.listen(0)
  await new Promise(resolve => listening.once('listening', resolve))
  closers.push(() => new Promise(resolve => listening.close(() => resolve())))
  return { url: `http://127.0.0.1:${(listening.address() as AddressInfo).port}`, requests }
}

describe('toUmami', () => {
  it('maps an event onto Umami\'s payload, with the visitor as its id', () => {
    expect(toUmami(event(), WEBSITE)).toEqual({
      type: 'event',
      payload: {
        website: WEBSITE,
        hostname: 'mygame.example',
        url: '/play?utm_source=x',
        referrer: 'https://news.example.com',
        title: 'My Game',
        screen: '1920x1080',
        language: 'en-US',
        id: 'a'.repeat(32),
        ip: '203.0.113.0',
        userAgent: CHROME,
        timestamp: Date.parse('2026-12-06T12:00:00.000Z') / 1000,
      },
    })
  })

  it('names custom events the way Umami takes them', () => {
    const payload = toUmami(event({
      type: 'event',
      name: '=cmd',
      data: { level: 2 },
    }), WEBSITE).payload
    expect(payload).toMatchObject({
      name: 'cmd',
      data: { level: 2 },
    })
    expect(toUmami(event({
      type: 'event',
      name: 'win',
      visitorId: undefined,
      client: undefined,
      source: 'server',
    }), WEBSITE).payload.id).toBe('server')
  })
})

describe('parseOptions', () => {
  it('defaults to Umami Cloud and wants a real website id', () => {
    expect(parseOptions({}, {})).toMatchObject({ url: UMAMI_CLOUD_URL, websiteId: undefined })
    expect(parseOptions({ url: 'https://umami.example.com/', websiteId: 'nope' }, {})).toMatchObject({ url: 'https://umami.example.com', websiteId: undefined })
    expect(parseOptions({ websiteId: 'nope' }, { MAVONENGINE_UMAMI_WEBSITE_ID: WEBSITE }).websiteId).toBe(WEBSITE)
  })

  it('sends batches to a self-hosted Umami, never to Umami Cloud', () => {
    expect(parseOptions({ url: 'https://umami.example.com' }, {}).batch).toBe(true)
    expect(parseOptions({ url: 'https://umami.example.com', batch: false }, {}).batch).toBe(false)
    expect(parseOptions({}, { MAVONENGINE_UMAMI_URL: 'https://umami.example.com' }).batch).toBe(true)
    // Umami Cloud's gateway answers /api/batch with 400 "Missing website ID"
    expect(parseOptions({}, {}).batch).toBe(false)
    expect(parseOptions({ batch: true }, {}).batch).toBe(false)
    expect(parseOptions({ url: `${UMAMI_CLOUD_URL}/` }, {}).batch).toBe(false)
  })
})

describe('the provider', () => {
  it('sends batches to /api/batch', async () => {
    const umami = await fakeUmami()
    const provider = umamiProvider({
      ...parseOptions({ url: umami.url }, {}),
      websiteId: WEBSITE,
    })
    expect(provider).toMatchObject({ name: 'umami', queued: true, wantsClient: true })
    await provider.collectBatch!([
      event(),
      event({ id: 'e2', url: '/shop' }),
    ])
    expect(umami.requests).toHaveLength(1)
    expect(umami.requests[0]).toMatchObject({ path: '/api/batch', userAgent: USER_AGENT })
    expect(umami.requests[0]!.body.map(item => item.payload.url)).toEqual(['/play?utm_source=x', '/shop'])
  })

  it('sends one event to /api/send as the visitor\'s browser', async () => {
    const umami = await fakeUmami()
    const provider = umamiProvider({
      ...parseOptions({ url: umami.url, batch: false }, {}),
      websiteId: WEBSITE,
    })
    expect(provider.collectBatch).toBeUndefined()
    await provider.collect(event())
    expect(umami.requests[0]).toMatchObject({ path: '/api/send', userAgent: CHROME })
  })

  it('throws when Umami turns it down, so the queue tries again', async () => {
    const umami = await fakeUmami(500)
    const provider = umamiProvider({
      ...parseOptions({ url: umami.url }, {}),
      websiteId: WEBSITE,
    })
    await expect(provider.collect(event())).rejects.toThrow(/Umami answered 500/)
  })
})

describe('the plugin', () => {
  async function servers(umamiOptions: Record<string, unknown>) {
    const umami = await fakeUmami()
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }
    const queue = new Queue(null, { pollIntervalMs: 5 })
    const apis: Record<string, unknown> = {}
    const context = (pkg: string, options: Record<string, unknown>) => ({
      package: pkg,
      options,
      server: {},
      logger,
      queue,
      appUrl: 'https://mygame.example',
      table: (name: string) => `analytics_${name}`,
      plugin: (name: string) => apis[name],
    }) as unknown as ServerPluginContext
    const analyticsCtx = context('@mavonengine/analytics', { flushMs: 0 })
    apis['@mavonengine/analytics'] = analyticsPlugin.api(analyticsCtx)
    analyticsPlugin.setup(analyticsCtx)
    plugin.setup(context('@mavonengine/umami', { url: umami.url, ...umamiOptions }))
    queue.start()

    const app = express()
    app.set('trust proxy', true)
    analyticsPlugin.http(app, analyticsCtx)
    const listening = app.listen(0)
    await new Promise(resolve => listening.once('listening', resolve))
    closers.push(async () => {
      await analyticsPlugin.destroy(analyticsCtx)
      await queue.stop()
      await new Promise(resolve => listening.close(resolve))
    })
    const game = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`
    return {
      umami,
      logger,
      game,
      analytics: apis['@mavonengine/analytics'] as { providers: string[] },
    }
  }

  it('sends what the game tracks on to Umami, with the address anonymized', async () => {
    const { umami, game, analytics } = await servers({ websiteId: WEBSITE })
    expect(analytics.providers).toEqual(['memory', 'umami'])

    await fetch(`${game}/api/analytics/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': CHROME, 'X-Forwarded-For': '203.0.113.77' },
      body: JSON.stringify({
        events: [
          { type: 'pageview', url: '/?email=a@b.c' },
        ],
      }),
    })

    await vi.waitFor(() => expect(umami.requests).toHaveLength(1), { timeout: 2000 })
    const [item] = umami.requests[0]!.body
    expect(item!.payload).toMatchObject({
      website: WEBSITE,
      url: '/',
      ip: '203.0.113.0',
      userAgent: CHROME,
      hostname: 'mygame.example',
    })
    expect(item!.payload.id).toMatch(/^[0-9a-f]{32}$/)
  })

  it('says what is missing instead of sending', async () => {
    const { logger, analytics } = await servers({})
    expect(analytics.providers).toEqual(['memory'])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no website id'))
  })
})
