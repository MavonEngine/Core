import { afterEach, describe, expect, it, vi } from 'vitest'
import MetricsClient, { httpSource, MAX_LOG_LINES, MetricsSourceError } from '../src/dashboard/MetricsClient'

function response(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('httpSource', () => {
  it('sends the token as a bearer header', async () => {
    const fetch = vi.fn(async () => response(200, { uptime: 1 }))
    const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', token: 'secret', fetch })

    expect(await source.fetch()).toEqual({ uptime: 1 })
    expect(fetch).toHaveBeenCalledWith('http://localhost:8050/api/game/metrics', expect.objectContaining({
      headers: { Authorization: 'Bearer secret' },
    }))
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'disabled'],
    [500, 'unreachable'],
  ])('maps HTTP %i to %s', async (status, expected) => {
    const source = httpSource({
      url: 'http://x.test',
      fetch: async () => response(status),
    })

    await expect(source.fetch()).rejects.toMatchObject({ status: expected })
  })

  it('reports network errors as unreachable', async () => {
    const source = httpSource({
      url: 'http://x.test',
      fetch: async () => {
        throw new Error('ECONNREFUSED')
      },
    })

    await expect(source.fetch()).rejects.toMatchObject({
      status: 'unreachable',
      message: expect.stringContaining('ECONNREFUSED'),
    })
  })
})

describe('metricsClient', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('goes live after a successful poll', async () => {
    const client = new MetricsClient({
      label: 'test',
      fetch: async () => ({ uptime: 42 }),
    })
    const listener = vi.fn()
    client.onChange(listener)

    expect(client.state.status).toBe('connecting')

    await client.poll()

    expect(client.state.status).toBe('live')
    expect(client.state.snapshot?.uptime).toBe(42)
    expect(client.state.lastUpdate).not.toBeNull()
    expect(listener).toHaveBeenCalledWith(client.state)
  })

  it('keeps the last snapshot when a poll fails', async () => {
    let fail = false
    const client = new MetricsClient({
      label: 'test',
      fetch: async () => {
        if (fail)
          throw new MetricsSourceError('gone', 'unreachable')
        return { uptime: 1 }
      },
    })

    await client.poll()
    fail = true
    await client.poll()

    expect(client.state.status).toBe('unreachable')
    expect(client.state.error).toBe('gone')
    expect(client.state.failures).toBe(1)
    expect(client.state.snapshot?.uptime).toBe(1)

    fail = false
    await client.poll()

    expect(client.state.status).toBe('live')
    expect(client.state.error).toBeNull()
    expect(client.state.failures).toBe(0)
  })

  it('backs off exponentially while failing, up to the max', async () => {
    const client = new MetricsClient(
      {
        label: 'test',
        fetch: async () => { throw new Error('nope') },
      },
      { intervalMs: 1000, maxBackoffMs: 5000 },
    )

    expect(client.nextDelay()).toBe(1000)
    await client.poll()
    expect(client.nextDelay()).toBe(2000)
    await client.poll()
    expect(client.nextDelay()).toBe(4000)
    await client.poll()
    expect(client.nextDelay()).toBe(5000)
  })

  it('polls quickly without backoff until a starting server first answers', async () => {
    let up = false
    const client = new MetricsClient(
      {
        label: 'test',
        fetch: async () => {
          if (!up)
            throw new Error('nope')
          return {}
        },
      },
      { intervalMs: 1000, startupIntervalMs: 250 },
    )

    await client.poll()
    await client.poll()
    expect(client.nextDelay()).toBe(250)

    up = true
    await client.poll()
    expect(client.nextDelay()).toBe(1000)

    up = false
    await client.poll()
    expect(client.nextDelay()).toBe(2000)
  })

  it('polls on an interval until stopped', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => ({}))
    const client = new MetricsClient({ label: 'test', fetch }, { intervalMs: 1000 })

    client.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(2)

    client.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refresh polls immediately without doubling the schedule', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => ({}))
    const client = new MetricsClient({ label: 'test', fetch }, { intervalMs: 1000 })

    client.start()
    await vi.advanceTimersByTimeAsync(0)
    await client.refresh()
    expect(fetch).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(3)

    client.stop()
  })

  describe('logs', () => {
    function logSource(pages: Array<{ entries: unknown[], latestId: number } | Error>) {
      const calls: number[] = []
      return {
        calls,
        source: {
          label: 'test',
          fetch: async () => ({}),
          fetchLogs: async (afterId: number) => {
            calls.push(afterId)
            const page = pages.shift()!
            if (page instanceof Error)
              throw page
            return page
          },
        },
      }
    }

    const entry = (id: number) => ({
      id,
      timestamp: 0,
      level: 'info',
      message: `line ${id}`,
    })

    it('appends only new lines and asks for what comes after', async () => {
      const { source, calls } = logSource([
        {
          entries: [
            entry(1),
            entry(2),
          ],
          latestId: 2,
        },
        {
          entries: [
            entry(3),
          ],
          latestId: 3,
        },
      ])
      const client = new MetricsClient(source)

      await client.poll()
      await client.poll()

      expect(calls).toEqual([0, 2])
      expect(client.state.logs.map(l => l.id)).toEqual([1, 2, 3])
      expect(client.state.logsAvailable).toBe(true)
    })

    it('starts over when the server restarts', async () => {
      const { source, calls } = logSource([
        {
          entries: [
            entry(1),
            entry(2),
            entry(3),
          ],
          latestId: 3,
        },
        { entries: [], latestId: 1 },
        {
          entries: [
            entry(1),
          ],
          latestId: 1,
        },
      ])
      const client = new MetricsClient(source)

      await client.poll()
      await client.poll()

      expect(calls).toEqual([0, 3, 0])
      expect(client.state.logs.map(l => l.id)).toEqual([1])
    })

    it('stops asking once the server says logs are not available', async () => {
      const { source, calls } = logSource([
        new MetricsSourceError('not found', 'disabled'),
      ])
      const client = new MetricsClient(source)

      await client.poll()
      await client.poll()

      expect(calls).toEqual([0])
      expect(client.state.logsAvailable).toBe(false)
      expect(client.state.status).toBe('live')
    })

    it('keeps trying after a transient log error', async () => {
      const { source, calls } = logSource([
        new MetricsSourceError('blip', 'unreachable'),
        {
          entries: [
            entry(1),
          ],
          latestId: 1,
        },
      ])
      const client = new MetricsClient(source)

      await client.poll()
      await client.poll()

      expect(calls).toEqual([0, 0])
      expect(client.state.logs).toHaveLength(1)
    })

    it('caps the number of lines kept', async () => {
      const entries = Array.from({ length: MAX_LOG_LINES + 10 }, (_, i) => entry(i + 1))
      const { source } = logSource([
        { entries, latestId: entries.length },
      ])
      const client = new MetricsClient(source)

      await client.poll()

      expect(client.state.logs).toHaveLength(MAX_LOG_LINES)
      expect(client.state.logs[0].id).toBe(11)
    })

    it('follows requests the same way as logs', async () => {
      const request = (id: number) => ({
        id,
        timestamp: 0,
        method: 'GET',
        path: `/${id}`,
        status: 200,
        durationMs: 1,
        bytes: 1,
        address: null,
      })
      const pages = [
        {
          entries: [
            request(1),
            request(2),
          ],
          latestId: 2,
        },
        {
          entries: [
            request(3),
          ],
          latestId: 3,
        },
      ]
      const calls: number[] = []
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRequests: async (afterId: number) => {
          calls.push(afterId)
          return pages.shift()!
        },
      })

      expect(client.state.logsAvailable).toBe(false)
      await client.poll()
      await client.poll()

      expect(calls).toEqual([0, 2])
      expect(client.state.requests.map(r => r.path)).toEqual(['/1', '/2', '/3'])
      expect(client.state.requestsAvailable).toBe(true)
    })

    it('marks requests unavailable on an older server without failing the poll', async () => {
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRequests: async () => {
          throw new MetricsSourceError('not found', 'disabled')
        },
      })

      await client.poll()

      expect(client.state.requestsAvailable).toBe(false)
      expect(client.state.status).toBe('live')
    })

    it('follows packets and the state sync only while the network is watched', async () => {
      const packetCalls: number[] = []
      let syncCalls = 0
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPackets: async (afterId: number) => {
          packetCalls.push(afterId)
          return {
            latestId: afterId + 1,
            records: [
              {
                id: afterId + 1,
                timestamp: 1,
                kind: 'packet',
                direction: 'out',
                type: 'sv_state',
                peer: 'p1',
                bytes: 120,
                tick: 4,
                info: { entities: 2 },
              },
            ],
          }
        },
        fetchSync: async () => {
          syncCalls++
          return {
            tick: 4,
            tickRate: 30,
            syncDistance: 100,
            editors: ['e1'],
            players: [
              {
                id: 'p1',
                displayName: 'Ada',
                ack: 3,
                tracked: ['p1', 'rock'],
                lastState: { tick: 4, bytes: 120, entities: 2 },
              },
            ],
            entities: [
              { id: 'p1', player: true, trackedBy: 1 },
              { id: 'rock', trackedBy: 1 },
              { id: 'tree', trackedBy: 0 },
            ],
          }
        },
      })

      await client.poll()
      expect(packetCalls).toEqual([])
      expect(client.state).toMatchObject({ packets: [], packetsAvailable: null, sync: null })

      client.watchNetwork = true
      await client.poll()
      await client.poll()

      expect(packetCalls).toEqual([0, 1])
      expect(syncCalls).toBe(2)
      expect(client.state.packetsAvailable).toBe(true)
      expect(client.state.packets).toEqual([
        {
          id: 1,
          timestamp: 1,
          kind: 'packet',
          direction: 'out',
          type: 'sv_state',
          peer: 'p1',
          bytes: 120,
          tick: 4,
          sequenceId: null,
          reliable: false,
          info: { entities: 2 },
        },
        expect.objectContaining({ id: 2 }),
      ])
      expect(client.state.sync).toEqual({
        tick: 4,
        tickRate: 30,
        syncDistance: 100,
        entities: 3,
        untracked: 1,
        editors: 1,
        players: [
          {
            id: 'p1',
            displayName: 'Ada',
            tracked: 2,
            ack: 3,
            lastState: { tick: 4, bytes: 120, entities: 2 },
            account: null,
          },
        ],
      })
    })

    it('marks the network unavailable on a production or older server without failing the poll', async () => {
      let syncCalls = 0
      const disabled = async () => {
        syncCalls++
        throw new MetricsSourceError('not found', 'disabled')
      }
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPackets: disabled,
        fetchSync: disabled,
      })
      client.watchNetwork = true

      await client.poll()
      await client.poll()

      expect(client.state).toMatchObject({ status: 'live', packetsAvailable: false, sync: null })
      expect(syncCalls).toBe(2)
    })

    it('loads the content of a packet, and closes it again', async () => {
      const records: Record<number, unknown> = {
        1: {
          id: 1,
          kind: 'packet',
          bytes: 30,
          payload: { tick: 4, entities: [] },
        },
        2: {
          id: 2,
          kind: 'event',
          info: {
            count: 1,
            entities: ['rock'],
          },
        },
        3: { id: 3, kind: 'packet', bytes: 30 },
        4: { id: 4, kind: 'packet', bytes: 0 },
      }
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPacket: async id => ({ record: records[id] ?? null }),
      })
      const seen: (string | undefined)[] = []
      client.onChange(state => seen.push(state.packetDetail?.status))

      await client.inspectPacket(1)
      expect(seen).toEqual(['loading', 'loaded'])
      expect(client.state.packetDetail).toEqual({
        id: 1,
        status: 'loaded',
        lines: [
          '{',
          '  "tick": 4,',
          '  "entities": []',
          '}',
        ],
      })

      await client.inspectPacket(2)
      expect(client.state.packetDetail!.lines.join('')).toContain('"rock"')
      await client.inspectPacket(3)
      expect(client.state.packetDetail).toMatchObject({ status: 'gone' })
      await client.inspectPacket(4)
      expect(client.state.packetDetail).toMatchObject({ status: 'empty' })
      await client.inspectPacket(99)
      expect(client.state.packetDetail).toMatchObject({ id: 99, status: 'gone' })

      await client.inspectPacket(null)
      expect(client.state.packetDetail).toBeNull()
    })

    it('keeps the packet that was opened last when an earlier one answers late', async () => {
      const pending = new Map<number, (value: unknown) => void>()
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPacket: id => new Promise(resolve => pending.set(id, resolve)),
      })

      const first = client.inspectPacket(1)
      const second = client.inspectPacket(2)
      pending.get(2)!({
        record: { id: 2, payload: 'second' },
      })
      pending.get(1)!({
        record: { id: 1, payload: 'first' },
      })
      await Promise.all([first, second])

      expect(client.state.packetDetail).toEqual({
        id: 2,
        status: 'loaded',
        lines: ['"second"'],
      })
    })

    it('reports a packet that could not be loaded', async () => {
      const failing = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPacket: async () => {
          throw new MetricsSourceError('Can\'t reach the server', 'unreachable')
        },
      })
      await failing.inspectPacket(1)
      expect(failing.state.packetDetail).toEqual({
        id: 1,
        status: 'error',
        lines: [],
        error: 'Can\'t reach the server',
      })

      const without = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
      })
      await without.inspectPacket(1)
      expect(without.state.packetDetail).toMatchObject({ id: 1, status: 'error' })
    })

    it('derives the network urls from the metrics url', async () => {
      const urls: string[] = []
      const fetch = (async (url: string) => {
        urls.push(url)
        return Response.json({})
      }) as unknown as typeof globalThis.fetch
      const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', fetch })

      await source.fetchPackets!(7)
      await source.fetchSync!()
      await source.fetchPacket!(12)

      expect(urls).toEqual([
        'http://localhost:8050/api/game/dev/net/packets?limit=2000&after=7',
        'http://localhost:8050/api/game/dev/net/sync',
        'http://localhost:8050/api/game/dev/net/packets/12',
      ])
    })

    it('fetches the endpoints with the first poll, then only now and then', async () => {
      const fetchRoutes = vi.fn(async () => ({
        routes: [
          {
            method: 'GET',
            path: '/api/scores',
            source: 'game',
            params: {},
          },
        ],
      }))
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRoutes,
      }, { routesIntervalMs: 60_000 })

      expect(client.state.routesAvailable).toBeNull()
      await client.poll()
      await client.poll()

      expect(fetchRoutes).toHaveBeenCalledTimes(1)
      expect(client.state.routes).toEqual([
        {
          method: 'GET',
          path: '/api/scores',
          source: 'game',
          params: {},
          devOnly: false,
        },
      ])
      expect(client.state.routesAvailable).toBe(true)

      // Asking for a refresh fetches them again
      await client.refresh()
      client.stop()
      expect(fetchRoutes).toHaveBeenCalledTimes(2)
    })

    it('marks the endpoints unavailable on an older server without failing the poll', async () => {
      const fetchRoutes = vi.fn(async () => {
        throw new MetricsSourceError('not found', 'disabled')
      })
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRoutes,
      })

      await client.poll()
      await client.poll()

      expect(fetchRoutes).toHaveBeenCalledTimes(1)
      expect(client.state.routesAvailable).toBe(false)
      expect(client.state.status).toBe('live')
    })

    it('fetches the plugins along with the endpoints', async () => {
      const fetchPlugins = vi.fn(async () => ({
        plugins: [
          {
            package: 'forest',
            version: '1.0.0',
            target: 'client',
            runningOnServer: false,
            usedPrefabs: ['Tree'],
          },
        ],
      }))
      const fetchRoutes = vi.fn(async () => ({ routes: [] }))
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRoutes,
        fetchPlugins,
      }, { routesIntervalMs: 60_000 })

      expect(client.state.pluginsAvailable).toBeNull()
      await client.poll()
      await client.poll()

      expect(fetchPlugins).toHaveBeenCalledTimes(1)
      expect(client.state.plugins).toEqual([
        {
          package: 'forest',
          enabled: true,
          installed: true,
          runningOnServer: false,
          version: '1.0.0',
          target: 'client',
          declaredPrefabs: [],
          usedPrefabs: ['Tree'],
        },
      ])
      expect(client.state.pluginsAvailable).toBe(true)
    })

    it('keeps the endpoints when the server doesn\'t list plugins, and tries again after a passing failure', async () => {
      const fetchRoutes = vi.fn(async () => ({ routes: [] }))
      const disabled = vi.fn(async () => {
        throw new MetricsSourceError('not found', 'disabled')
      })
      const older = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchRoutes,
        fetchPlugins: disabled,
      }, { routesIntervalMs: 60_000 })

      await older.poll()
      await older.poll()

      expect(older.state.pluginsAvailable).toBe(false)
      expect(older.state.routesAvailable).toBe(true)
      expect(disabled).toHaveBeenCalledTimes(1)
      expect(fetchRoutes).toHaveBeenCalledTimes(1)

      let fail = true
      const flaky = vi.fn(async () => {
        if (fail)
          throw new MetricsSourceError('timeout', 'unreachable')
        return { plugins: [] }
      })
      const client = new MetricsClient({
        label: 'test',
        fetch: async () => ({}),
        fetchPlugins: flaky,
      }, { routesIntervalMs: 60_000 })

      await client.poll()
      expect(client.state.pluginsAvailable).toBeNull()
      fail = false
      await client.poll()
      expect(client.state.pluginsAvailable).toBe(true)
    })

    it('derives the plugins url from the metrics url', async () => {
      const fetch = vi.fn(async () => response(200, { plugins: [] }))
      const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', fetch })

      await source.fetchPlugins!()

      expect(fetch).toHaveBeenCalledWith('http://localhost:8050/api/game/plugins', expect.anything())
    })

    it('derives the routes url from the metrics url', async () => {
      const fetch = vi.fn(async () => response(200, { routes: [] }))
      const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', fetch })

      await source.fetchRoutes!()

      expect(fetch).toHaveBeenCalledWith('http://localhost:8050/api/game/routes', expect.anything())
    })

    it('derives the requests url from the metrics url', async () => {
      const fetch = vi.fn(async () => response(200, { entries: [], latestId: 0 }))
      const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', fetch })

      await source.fetchRequests!(7)

      expect(fetch).toHaveBeenCalledWith('http://localhost:8050/api/game/requests?after=7', expect.anything())
    })

    it('derives the logs url from the metrics url', async () => {
      const fetch = vi.fn(async () => response(200, { entries: [], latestId: 0 }))
      const source = httpSource({ url: 'http://localhost:8050/api/game/metrics', fetch })

      await source.fetchLogs!(5)

      expect(fetch).toHaveBeenCalledWith('http://localhost:8050/api/game/logs?after=5', expect.anything())
    })
  })
})
