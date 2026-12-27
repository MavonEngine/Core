import type { Server as NodeServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HttpServerOptions } from '../../../../src/Networking/Server/Http/HttpServer'
import type { HttpRouteInfo } from '../../../../src/Networking/Server/Http/RouteInfo'
import type { RequestLogResponse } from '../../../../src/Networking/Server/Stats/RequestLog'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import NetRecorder from '../../../../src/Networking/Debug/NetRecorder'
import HttpServer, { METRICS_CLIENT_TIMEOUT_MS, parseEntityQuery } from '../../../../src/Networking/Server/Http/HttpServer'
import LogBuffer from '../../../../src/Networking/Server/Stats/LogBuffer'
import RequestLog from '../../../../src/Networking/Server/Stats/RequestLog'

const health = {
  serverTime: 'now',
  uptime: 1,
  players: 0,
  world: { entities: 0 },
  physics: {},
}
const snapshot = { schemaVersion: 1, players: [] }

let listener: NodeServer | undefined

let http: HttpServer

/** A response's JSON, as the test expects it */
const json = async <T = Record<string, unknown>>(res: Response) => await res.json() as T
interface Routes { routes: HttpRouteInfo[] }
interface Logs { latestId: number, entries: { message: string }[] }

async function serve(options: HttpServerOptions = {}) {
  const logger = {
    info: vi.fn(),
  } as never
  const metrics = {
    health: () => health,
    snapshot: () => snapshot,
  } as never

  http = new HttpServer(logger, metrics, options)

  listener = await new Promise<NodeServer>((resolve) => {
    const server = http.app.listen(0, '127.0.0.1', () => resolve(server))
  })

  const { port } = listener.address() as AddressInfo

  return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init)
}

describe('httpServer', () => {
  afterEach(() => {
    listener?.close()
    listener = undefined
    vi.unstubAllEnvs()
  })

  it('serves health', async () => {
    const request = await serve()

    const res = await request('/api/game/health')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(health)
  })

  describe('routes', () => {
    it('lists its own endpoints with what they do', async () => {
      const request = await serve()

      const res = await request('/api/game/routes')
      const { routes } = await res.json() as Routes

      expect(res.status).toBe(200)
      expect(routes.map(route => `${route.method} ${route.path}`)).toEqual([
        'GET /admin/{*page}',
        'GET /api/game/health',
        'GET /api/game/metrics',
        'GET /api/game/logs',
        'GET /api/game/requests',
        'GET /api/game/routes',
        'GET /api/game/plugins',
      ])
      expect(routes.every(route => route.source === 'engine' && route.summary && route.auth)).toBe(true)
      expect(routes.find(route => route.path === '/api/game/logs')!.query).toHaveProperty('after')
      expect(routes.some(route => route.devOnly)).toBe(false)
    })

    it('lists routes added to the app afterwards as the game\'s', async () => {
      const request = await serve()
      http.app.post('/api/scores/:id', (_req, res) => void res.end())

      const { routes } = await (await request('/api/game/routes')).json() as Routes

      expect(routes.at(-1)).toEqual({
        method: 'POST',
        path: '/api/scores/:id',
        source: 'game',
        params: { id: '' },
        devOnly: false,
      })
    })

    it('lists the dev endpoints only when they are served', async () => {
      const inspector = {
        scene: () => null,
        entities: () => ({}),
        entity: () => null,
      } as never
      const request = await serve({ inspector })

      const { routes } = await (await request('/api/game/routes')).json() as Routes
      const dev = routes.filter(route => route.path.startsWith('/api/game/dev/'))

      expect(dev.map(route => route.path)).toEqual(['/api/game/dev/scene', '/api/game/dev/entities', '/api/game/dev/entities/:id'])
      expect(dev[2].params).toEqual({ id: 'Id of the entity' })
      expect(dev.every(route => route.devOnly)).toBe(true)
      expect(routes.filter(route => !route.path.startsWith('/api/game/dev/')).some(route => route.devOnly)).toBe(false)
    })

    it('is protected like the metrics', async () => {
      const request = await serve({
        metrics: { token: 'secret' },
      })

      expect((await request('/api/game/routes')).status).toBe(401)
      expect((await request('/api/game/routes?token=secret')).status).toBe(200)
    })
  })

  describe('plugins', () => {
    const plugins = [
      {
        package: 'forest',
        enabled: true,
        installed: true,
        version: '1.0.0',
        declaredPrefabs: [],
        usedPrefabs: [],
        runningOnServer: true,
      },
    ]

    it('lists the plugins it is given, asked anew every time', async () => {
      const list = vi.fn(() => plugins)
      const request = await serve({ plugins: list })

      expect(await (await request('/api/game/plugins')).json()).toEqual({ plugins })
      await request('/api/game/plugins')
      expect(list).toHaveBeenCalledTimes(2)
    })

    it('is not found on a server that doesn\'t know its plugins', async () => {
      const request = await serve()

      expect((await request('/api/game/plugins')).status).toBe(404)
    })

    it('is protected like the metrics', async () => {
      const request = await serve({
        plugins: () => plugins,
        metrics: { token: 'secret' },
      })

      expect((await request('/api/game/plugins')).status).toBe(401)
      expect((await request('/api/game/plugins?token=secret')).status).toBe(200)
    })
  })

  describe('admin token', () => {
    function adminRoute() {
      http.app.post('/api/admin/reset', http.requireAdmin, (_req, res) => void res.json({ reset: true }))
    }

    it('lets localhost through without a token, and nobody else', async () => {
      const request = await serve()
      adminRoute()

      expect((await request('/api/admin/reset', { method: 'POST' })).status).toBe(200)

      // What Express would hand the guard for a request from another machine
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      }
      const next = vi.fn()
      http.requireAdmin({
        headers: {},
        socket: { remoteAddress: '203.0.113.9' },
      } as never, res as never, next)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('MAVONENGINE_ADMIN_TOKEN'),
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('lets nobody through without a token behind a reverse proxy, or in production', async () => {
      const request = await serve()
      adminRoute()

      const proxied = { 'X-Forwarded-For': '203.0.113.9' }
      expect((await request('/api/admin/reset', { method: 'POST', headers: proxied })).status).toBe(403)
      expect((await request('/api/game/metrics', { headers: proxied })).status).toBe(403)

      vi.stubEnv('NODE_ENV', 'production')
      expect((await request('/api/admin/reset', { method: 'POST' })).status).toBe(403)
    })

    it('lets nobody through without a token for another host name or from another site\'s page', async () => {
      const request = await serve()
      adminRoute()
      const guard = (headers: Record<string, string>) => {
        const next = vi.fn()
        http.requireAdmin({
          headers: { host: 'localhost:8050', ...headers },
          socket: { remoteAddress: '127.0.0.1' },
        } as never, {
          status: vi.fn().mockReturnThis(),
          json: vi.fn(),
        } as never, next)
        return next.mock.calls.length === 1
      }

      expect(guard({})).toBe(true)
      expect(guard({ host: '[::1]:8050' })).toBe(true)
      expect(guard({ host: 'game.localhost' })).toBe(true)
      expect(guard({ host: 'mygame.com' })).toBe(false)
      expect(guard({ host: 'localhost.mygame.com' })).toBe(false)
      expect(guard({ host: '' })).toBe(false)

      expect(guard({ 'sec-fetch-site': 'none' })).toBe(true)
      expect(guard({ 'origin': 'http://localhost:5173', 'sec-fetch-site': 'same-site' })).toBe(true)
      expect(guard({ 'sec-fetch-site': 'cross-site' })).toBe(false)
      expect(guard({ origin: 'https://evil.example' })).toBe(false)
      expect(guard({ origin: 'null' })).toBe(false)

      expect((await request('/api/admin/reset', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      })).status).toBe(403)
    })

    it('wants the token as a bearer header when one is set, also from localhost', async () => {
      const request = await serve({ adminToken: 'secret' })
      adminRoute()
      const post = (headers: Record<string, string> = {}, query = '') => request(`/api/admin/reset${query}`, { method: 'POST', headers })

      expect((await post()).status).toBe(401)
      expect((await post({ Authorization: 'Bearer wrong' })).status).toBe(401)
      expect((await post({ Authorization: 'secret' })).status).toBe(401)
      // Not in the URL, where it would end up in logs
      expect((await post({}, '?token=secret')).status).toBe(401)

      const res = await post({ Authorization: 'Bearer secret' })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ reset: true })
    })

    it('checks a candidate without giving the token away', async () => {
      await serve({ adminToken: 'secret' })
      expect(http.adminToken.configured).toBe(true)
      expect(http.adminToken.matches('secret')).toBe(true)
      expect(http.adminToken.matches('wrong')).toBe(false)
      expect(http.adminToken.matches('')).toBe(false)
      expect(JSON.stringify(http.adminToken)).not.toContain('secret')
      listener?.close()

      await serve()
      expect(http.adminToken.configured).toBe(false)
      expect(http.adminToken.matches('')).toBe(false)
    })

    it('also opens the metrics, next to their own token', async () => {
      const request = await serve({
        adminToken: 'admin',
        metrics: { token: 'metrics' },
      })
      adminRoute()

      expect((await request('/api/game/metrics')).status).toBe(401)
      expect((await request('/api/game/metrics', {
        headers: { Authorization: 'Bearer metrics' },
      })).status).toBe(200)
      expect((await request('/api/game/metrics', {
        headers: { Authorization: 'Bearer admin' },
      })).status).toBe(200)
      expect((await request('/api/game/metrics?token=admin')).status).toBe(200)

      // The metrics token reads, it doesn't administer
      expect((await request('/api/admin/reset', {
        method: 'POST',
        headers: { Authorization: 'Bearer metrics' },
      })).status).toBe(401)
    })

    it('turns the metrics on in production by itself', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const request = await serve({ adminToken: 'admin' })

      expect((await request('/api/game/metrics')).status).toBe(401)
      expect((await request('/api/game/metrics', {
        headers: { Authorization: 'Bearer admin' },
      })).status).toBe(200)
    })

    it('says on the routes it guards who may call them, unless they say so themselves', async () => {
      const request = await serve({ adminToken: 'secret' })
      adminRoute()

      const { routes } = await (await request('/api/game/routes', {
        headers: { Authorization: 'Bearer secret' },
      })).json() as Routes
      const reset = routes.find(route => route.path === '/api/admin/reset')

      expect(reset).toMatchObject({ method: 'POST', source: 'game', auth: 'The server\'s admin token as `Authorization: Bearer <token>`' })
      expect(routes.find(route => route.path === '/api/game/health')!.auth).toBe('None')

      // Without a token the same route says it is localhost only
      listener?.close()
      const local = await serve()
      adminRoute()
      const listed = await (await local('/api/game/routes')).json() as Routes
      expect(listed.routes.find(route => route.path === '/api/admin/reset')!.auth).toContain('Requests from localhost only')
    })
  })

  it('listens on the address it is given, and on every one without', async () => {
    const started = async (options: HttpServerOptions) => {
      const server = new HttpServer({
        info: vi.fn(),
      } as never, {} as never, { port: 0, ...options })
      server.start()
      const node = server.server!
      if (!node.listening)
        await once(node, 'listening')
      const { address } = node.address() as AddressInfo
      node.close()
      return address
    }

    expect(await started({ host: '127.0.0.1' })).toBe('127.0.0.1')
    expect(['::', '0.0.0.0']).toContain(await started({}))
    // As an environment variable that's set to nothing
    expect(['::', '0.0.0.0']).toContain(await started({ host: '' }))
  })

  it('serves metrics to localhost without a token', async () => {
    const request = await serve()

    const res = await request('/api/game/metrics')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(snapshot)
  })

  it('requires the token when one is configured', async () => {
    const request = await serve({
      metrics: { token: 'secret' },
    })

    expect((await request('/api/game/metrics')).status).toBe(401)
    expect((await request('/api/game/metrics?token=wrong')).status).toBe(401)
    expect((await request('/api/game/metrics?token=secret')).status).toBe(200)

    const res = await request('/api/game/metrics', {
      headers: { Authorization: 'Bearer secret' },
    })
    expect(res.status).toBe(200)
  })

  it('can be disabled', async () => {
    const request = await serve({
      metrics: { enabled: false },
    })

    expect((await request('/api/game/metrics')).status).toBe(404)
    expect((await request('/api/game/health')).status).toBe(200)
  })

  it('is disabled in production unless a token is set', async () => {
    vi.stubEnv('NODE_ENV', 'production')

    const request = await serve()
    expect((await request('/api/game/metrics')).status).toBe(404)

    listener?.close()

    const withToken = await serve({
      metrics: { token: 'secret' },
    })
    expect((await withToken('/api/game/metrics?token=secret')).status).toBe(200)
  })

  it('serves logs after an id', async () => {
    const logs = new LogBuffer()
    logs.push('info', 'one')
    logs.push('warn', 'two')

    const request = await serve({ logs })

    const all = await json<Logs>(await request('/api/game/logs'))
    expect(all.latestId).toBe(2)
    expect(all.entries.map(e => e.message)).toEqual(['one', 'two'])

    const newer = await json<Logs>(await request('/api/game/logs?after=1'))
    expect(newer.entries.map(e => e.message)).toEqual(['two'])

    expect((await json<Logs>(await request('/api/game/logs?after=nope'))).entries).toHaveLength(2)
  })

  it('protects logs like metrics', async () => {
    const request = await serve({
      logs: new LogBuffer(),
      metrics: { token: 'secret' },
    })

    expect((await request('/api/game/logs')).status).toBe(401)
    expect((await request('/api/game/logs?token=secret')).status).toBe(200)
  })

  it('404s logs without a buffer', async () => {
    const request = await serve()

    expect((await request('/api/game/logs')).status).toBe(404)
  })

  it('serves recorded requests after an id, protected like metrics', async () => {
    const requests = new RequestLog()
    requests.push({
      timestamp: 0,
      method: 'GET',
      path: '/one',
      status: 200,
      durationMs: 1,
      bytes: 10,
      address: null,
    })
    requests.push({
      timestamp: 0,
      method: 'GET',
      path: '/two',
      status: 404,
      durationMs: 1,
      bytes: 10,
      address: null,
    })

    const request = await serve({
      requests,
      metrics: { token: 'secret' },
    })

    expect((await request('/api/game/requests')).status).toBe(401)

    const newer = await json<RequestLogResponse>(await request('/api/game/requests?after=1&token=secret'))
    expect(newer.latestId).toBe(2)
    expect(newer.entries.map(e => e.path)).toEqual(['/two'])
  })

  it.each([
    { trust: undefined, forwarded: '203.0.113.7', address: '127.0.0.1' },
    { trust: 'loopback', forwarded: '203.0.113.7', address: '203.0.113.7' },
    // What the visitor sent itself, before the address the proxy added
    { trust: 'loopback', forwarded: '1.2.3.4, 203.0.113.7', address: '203.0.113.7' },
  ])('logs $address for "$forwarded" with trust proxy $trust', async ({ trust, forwarded, address }) => {
    const requests = new RequestLog()
    http = new HttpServer({
      info: vi.fn(),
    } as never, {} as never, { requests, port: 0, host: '127.0.0.1' })
    http.start()
    listener = http.server!
    await once(listener, 'listening')
    if (trust)
      http.app.set('trust proxy', trust)
    http.app.get('/page', (_req, res) => void res.send('ok'))
    listener.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'))

    const headers = { 'X-Forwarded-For': forwarded }
    const { port } = listener.address() as AddressInfo
    await (await fetch(`http://127.0.0.1:${port}/page`, { headers })).text()
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        port,
        host: '127.0.0.1',
        path: '/ws',
        headers: { ...headers, Connection: 'Upgrade', Upgrade: 'websocket' },
      })
      req.on('response', res => res.resume())
      req.on('error', () => resolve())
      req.on('close', () => resolve())
      req.end()
    })

    await vi.waitFor(() => {
      expect(requests.since().entries.map(e => [
        e.method,
        e.address?.replace('::ffff:', ''),
      ])).toEqual([
        ['GET', address],
        ['WS', address],
      ])
    })
  })

  it('404s requests without a request log', async () => {
    const request = await serve()

    expect((await request('/api/game/requests')).status).toBe(404)
  })

  it('tracks whether metrics were fetched recently', async () => {
    const request = await serve()

    expect(http.metricsClientActive()).toBe(false)

    await request('/api/game/metrics')

    expect(http.metricsClientActive()).toBe(true)
    expect(http.metricsClientActive(Date.now() + METRICS_CLIENT_TIMEOUT_MS + 1)).toBe(false)
  })

  it('does not count rejected metrics requests', async () => {
    const request = await serve({
      metrics: { token: 'secret' },
    })

    await request('/api/game/metrics')

    expect(http.metricsClientActive()).toBe(false)
  })

  describe('dev endpoints', () => {
    function fakeInspector() {
      return {
        scene: vi.fn(() => ({ name: 'Forest' })),
        entities: vi.fn(() => ({ total: 0, entities: [] })),
        entity: vi.fn((id: string) => id === 'rock'
          ? { id: 'rock' }
          : null),
      }
    }

    it('serves the scene and entities', async () => {
      const inspector = fakeInspector()
      const request = await serve({ inspector: inspector as never })

      expect(http.devEndpointsEnabled).toBe(true)
      expect(await (await request('/api/game/dev/scene')).json()).toEqual({
        scene: { name: 'Forest' },
      })
      expect(await (await request('/api/game/dev/entities/rock')).json()).toEqual({
        entity: { id: 'rock' },
      })
      expect(await (await request('/api/game/dev/entities/nope')).json()).toEqual({ entity: null })

      expect((await request('/api/game/dev/entities?type=Rock&near=1,2,3&radius=5&limit=2')).status).toBe(200)
      expect(inspector.entities).toHaveBeenCalledWith({
        type: 'Rock',
        near: { x: 1, y: 2, z: 3 },
        radius: 5,
        limit: 2,
      })

      const bad = await request('/api/game/dev/entities?near=1,2')
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({ error: 'near must be x,y,z' })
    })

    it('serves the recorded packets and the state sync', async () => {
      const net = new NetRecorder({ enabled: true })
      net.packet('out', 'sv_state', { tick: 1, entities: [] }, { peer: 'p1' })
      net.packet('in', 'command', { type: 'cl_move', sequenceId: 2 }, { peer: 'p1' })
      const request = await serve({
        net: {
          net,
          syncSnapshot: () => ({ tick: 9 }) as never,
        },
      })

      const all = await (await request('/api/game/dev/net/packets')).json()
      expect(all).toMatchObject({
        enabled: true,
        latestId: 2,
        matched: 2,
        records: [
          { type: 'sv_state' },
          { type: 'command' },
        ],
      })

      const filtered = await json(await request('/api/game/dev/net/packets?after=1&direction=in&peer=p1&limit=5'))
      expect(filtered.records).toMatchObject([
        { id: 2, type: 'command', sequenceId: 2 },
      ])

      expect(await (await request('/api/game/dev/net/packets/1')).json()).toMatchObject({
        record: {
          id: 1,
          payload: { tick: 1, entities: [] },
        },
      })
      expect(await (await request('/api/game/dev/net/packets/99')).json()).toEqual({ record: null })
      expect(await (await request('/api/game/dev/net/sync')).json()).toEqual({ tick: 9 })

      const bad = await request('/api/game/dev/net/packets?kind=frame')
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({ error: 'kind must be packet or event' })
    })

    it('does not serve the network debug endpoints in production or without a source', async () => {
      expect((await (await serve({
        inspector: fakeInspector() as never,
      }))('/api/game/dev/net/sync')).status).toBe(404)
      listener?.close()

      vi.stubEnv('NODE_ENV', 'production')
      const request = await serve({
        net: {
          net: new NetRecorder({ enabled: true }),
          syncSnapshot: () => ({}) as never,
        },
        metrics: { token: 'secret' },
      })
      expect((await request('/api/game/dev/net/sync?token=secret')).status).toBe(404)
      expect((await request('/api/game/dev/net/packets?token=secret')).status).toBe(404)
    })

    it('are not registered without an inspector', async () => {
      const request = await serve()

      expect(http.devEndpointsEnabled).toBe(false)
      expect((await request('/api/game/dev/scene')).status).toBe(404)
    })

    it('are protected like metrics', async () => {
      const request = await serve({
        inspector: fakeInspector() as never,
        metrics: { token: 'secret' },
      })

      expect((await request('/api/game/dev/scene')).status).toBe(401)
      expect((await request('/api/game/dev/entities')).status).toBe(401)
      expect((await request('/api/game/dev/scene?token=secret')).status).toBe(200)
    })

    it('follow metrics being turned off', async () => {
      const request = await serve({
        inspector: fakeInspector() as never,
        metrics: { enabled: false },
      })

      expect((await request('/api/game/dev/scene')).status).toBe(404)
    })

    it('do not exist in production, even with a valid token', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const inspector = fakeInspector()

      const request = await serve({
        inspector: inspector as never,
        metrics: { token: 'secret' },
      })

      expect(http.devEndpointsEnabled).toBe(false)
      // Metrics still work with the token, the dev routes don't
      expect((await request('/api/game/metrics?token=secret')).status).toBe(200)
      expect((await request('/api/game/dev/scene?token=secret')).status).toBe(404)
      expect((await request('/api/game/dev/entities?token=secret')).status).toBe(404)
      expect((await request('/api/game/dev/entities/rock?token=secret')).status).toBe(404)
      expect(inspector.scene).not.toHaveBeenCalled()
    })
  })
})

describe('parseEntityQuery', () => {
  it('ignores empty values and rejects bad numbers', () => {
    expect(parseEntityQuery({})).toEqual({})
    expect(parseEntityQuery({ type: '', limit: '' })).toEqual({})
    expect(parseEntityQuery({ offset: '3' })).toEqual({ offset: 3 })
    expect(parseEntityQuery({ limit: '-1' })).toBe('limit must be a number, at least 0')
    expect(parseEntityQuery({ radius: 'far' })).toBe('radius must be a number, at least 0')
    expect(parseEntityQuery({ near: '1,x,3' })).toBe('near must be x,y,z')
  })
})
