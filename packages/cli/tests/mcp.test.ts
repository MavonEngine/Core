import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { parseMcpArgs } from '../src/commands/mcp'
import { compareEntities } from '../src/mcp/clientTools'
import { writeMcpConfig } from '../src/mcp/config'
import GameServerClient from '../src/mcp/GameServerClient'
import { mergeTimeline } from '../src/mcp/networkTools'
import { createMcpServer } from '../src/mcp/server'
import { readJson } from './json'

/** What an MCP tool answered */
interface ToolResult { isError?: boolean, content: { type?: string, text?: string, data?: string, mimeType?: string }[] }

/** A log or request listing, as the tools answer it */
interface Entries { latestId: number, entries: { id: number, time?: string }[] }

const metrics = {
  schemaVersion: 1,
  tickRate: 30,
  players: [
    { id: 'p1', displayName: 'Ada' },
  ],
  cpu: {
    current: 12,
    avg1s: 11,
    avg10s: 10,
    avg60s: 9,
    history: [
      { cpuPercentage: 1 },
    ],
  },
  bandwidth: {
    sentPerSecond: 100,
    receivedPerSecond: 50,
    history: [
      { sent: 1 },
    ],
  },
  tick: {
    budgetMs: 33.33,
    latest: { durationMs: 2 },
    history: [
      { durationMs: 2 },
    ],
  },
}

type Route = (url: URL) => Response | undefined

/** A fetch that answers from `routes` and 404s anything else, recording the URLs asked for */
function fakeFetch(routes: Record<string, unknown | Route>) {
  const calls: URL[] = []
  const fetch = (async (input: URL) => {
    const url = new URL(input)
    calls.push(url)
    const route = routes[url.pathname]
    if (route === undefined)
      return new Response('', { status: 404 })
    const res = typeof route === 'function'
      ? (route as Route)(url)
      : Response.json(route)
    return res ?? new Response('', { status: 404 })
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const PLUGIN_LIST = 'https://plugins.test/plugins.json'

async function connect(routes: Record<string, unknown | Route>, url = 'http://localhost:8050', pluginList: Record<string, unknown | Route> | false = {}) {
  const { fetch, calls } = fakeFetch(routes)
  // The list of plugins that can be installed is on another host than the game server
  const web = fakeFetch(pluginList || {})
  const server = createMcpServer(new GameServerClient({ url, fetch }), undefined, pluginList
    ? { url: PLUGIN_LIST, fetch: web.fetch }
    : undefined)
  const client = new Client({ name: 'test', version: '0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([
    server.connect(a),
    client.connect(b),
  ])

  /** A tool's result, its JSON as `T`: what the test expects the tool to answer */
  async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean, content: { text: string }[] }
    const text = result.content[0]!.text
    return {
      isError: !!result.isError,
      text,
      data: (result.isError
        ? undefined
        : JSON.parse(text)) as T,
    }
  }

  return {
    client,
    call,
    calls,
    webCalls: web.calls,
  }
}

describe('mcp server', () => {
  it('lists read-only tools', async () => {
    const { client } = await connect({})

    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual([
      'available_plugins',
      'client_entities',
      'client_entity',
      'client_logs',
      'client_network',
      'client_packet',
      'client_packets',
      'client_scene',
      'client_screenshot',
      'client_status',
      'client_trace',
      'compare_entity',
      'database_overview',
      'database_rows',
      'get_entity',
      'get_scene',
      'list_clients',
      'list_entities',
      'list_players',
      'list_plugins',
      'network_packet',
      'network_packets',
      'network_sync',
      'network_timeline',
      'plugin_readme',
      'recent_logs',
      'recent_requests',
      'server_metrics',
      'server_status',
    ])
    expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true)
  })

  it('summarizes the status without history', async () => {
    const { call } = await connect({ '/api/game/metrics': metrics })

    const { data } = await call<{ cpu: { history?: unknown }, tick: { history?: unknown } } & Record<string, unknown>>('server_status')
    expect(data).toMatchObject({
      server: 'http://localhost:8050/',
      tickRate: 30,
      players: 1,
      cpu: { current: 12 },
      tick: { budgetMs: 33.33 },
    })
    expect(data.cpu.history).toBeUndefined()
    expect(data.tick.history).toBeUndefined()
  })

  it('includes metrics history only when asked', async () => {
    const { call } = await connect({ '/api/game/metrics': metrics })

    expect((await call<{ cpu: { history?: unknown[] } }>('server_metrics')).data.cpu.history).toBeUndefined()
    expect((await call<{ cpu: { history?: unknown[] } }>('server_metrics', { includeHistory: true })).data.cpu.history).toHaveLength(1)
    expect((await call('list_players')).data).toEqual(metrics.players)
  })

  it('reads the scene and can leave out its objects', async () => {
    const scene = {
      name: 'Forest',
      objects: [
        { id: 'a' },
        { id: 'b' },
      ],
    }
    const { call } = await connect({
      '/api/game/dev/scene': { scene },
    })

    expect((await call('get_scene')).data).toEqual(scene)
    expect((await call('get_scene', { includeObjects: false })).data).toEqual({ name: 'Forest', objectCount: 2 })
  })

  it('says when no scene is loaded', async () => {
    const { call } = await connect({
      '/api/game/dev/scene': { scene: null },
    })

    expect((await call('get_scene')).data).toMatchObject({ scene: null })
  })

  it('passes entity filters to the server', async () => {
    const { call, calls } = await connect({
      '/api/game/dev/entities': { total: 0, entities: [] },
    })

    await call('list_entities', {
      type: 'Rock',
      near: { x: 1, y: 2, z: 3 },
      radius: 10,
      limit: 5,
    })

    const params = Object.fromEntries(calls[0]!.searchParams)
    expect(params).toEqual({
      type: 'Rock',
      near: '1,2,3',
      radius: '10',
      limit: '5',
      offset: '0',
    })
  })

  it('gets one entity and explains a missing one', async () => {
    const { call } = await connect({
      '/api/game/dev/entities/rock%201': {
        entity: { id: 'rock 1' },
      },
      '/api/game/dev/entities/nope': { entity: null },
    })

    expect((await call('get_entity', { id: 'rock 1' })).data).toEqual({ id: 'rock 1' })

    const missing = await call('get_entity', { id: 'nope' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('No entity with id "nope"')
  })

  it('explains that the dev tools need a development server', async () => {
    const { call } = await connect({ '/api/game/metrics': metrics })

    for (const [tool, args] of [
      ['get_scene', {}],
      ['list_entities', {}],
      [
        'get_entity',
        { id: 'x' },
      ],
    ] as const) {
      const result = await call(tool, args)
      expect(result.isError).toBe(true)
      expect(result.text).toContain('NODE_ENV=production')
    }
  })

  it('filters logs by level and text, keeping the newest', async () => {
    const entries = [
      {
        id: 1,
        timestamp: 0,
        level: 'info',
        message: 'Server started',
      },
      {
        id: 2,
        timestamp: 0,
        level: 'warn',
        message: 'Slow tick',
      },
      {
        id: 3,
        timestamp: 0,
        level: 'error',
        message: 'Player crashed',
      },
      {
        id: 4,
        timestamp: 0,
        level: 'debug',
        message: 'Player moved',
      },
    ]
    const { call, calls } = await connect({
      '/api/game/logs': { entries, latestId: 4 },
    })

    const warn = (await call<Entries>('recent_logs', { level: 'warn' })).data
    expect(warn.entries.map(e => e.id)).toEqual([2, 3])
    expect(warn.latestId).toBe(4)
    expect(warn.entries[0].time).toBe('1970-01-01T00:00:00.000Z')

    expect((await call<Entries>('recent_logs', { contains: 'player', limit: 1 })).data.entries.map(e => e.id)).toEqual([4])

    await call('recent_logs', { afterId: 3 })
    expect(calls.at(-1)!.searchParams.get('after')).toBe('3')
  })

  it('filters requests', async () => {
    const entries = [
      { id: 1, path: '/api/game/health', status: 200 },
      { id: 2, path: '/assets/a.png', status: 404 },
      { id: 3, path: '/api/game/metrics', status: 500 },
    ]
    const { call } = await connect({
      '/api/game/requests': { entries, latestId: 3 },
    })

    expect((await call<Entries>('recent_requests', { minStatus: 400 })).data.entries.map(e => e.id)).toEqual([2, 3])
    expect((await call<Entries>('recent_requests', { pathContains: '/api/' })).data.entries.map(e => e.id)).toEqual([1, 3])
  })

  it('turns auth and connection failures into tool errors', async () => {
    const { call } = await connect({
      '/api/game/metrics': () => new Response('', { status: 401 }),
    })
    expect((await call('server_status')).text).toContain('--token')

    const down = createMcpServer(new GameServerClient({
      url: 'http://localhost:1',
      fetch: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch,
    }))
    const client = new Client({ name: 'test', version: '0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([
      down.connect(a),
      client.connect(b),
    ])
    const result = await client.callTool({ name: 'server_status', arguments: {} }) as { isError: boolean, content: { text: string }[] }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('Is it running?')
  })

  it('resolves paths under a base URL with a prefix', async () => {
    const { call, calls } = await connect({ '/game/api/game/metrics': metrics }, 'http://example.com/game')

    expect((await call('server_status')).isError).toBe(false)
    expect(calls[0]!.pathname).toBe('/game/api/game/metrics')
  })

  it('sends the token as a bearer header', async () => {
    let auth: string | null = null
    const fetch = (async (_url: URL, init: RequestInit) => {
      auth = new Headers(init.headers).get('authorization')
      return Response.json(metrics)
    }) as unknown as typeof globalThis.fetch

    await new GameServerClient({ url: 'http://localhost:8050', token: 'secret', fetch }).metrics()
    expect(auth).toBe('Bearer secret')
  })
})

describe('client tools', () => {
  const bridge = '/__mavonengine/clients'

  it('lists the open tabs', async () => {
    const { call } = await connect({
      [bridge]: {
        clients: [
          { id: 'tab1', playerId: 'p1' },
        ],
      },
    })

    expect((await call('list_clients')).data).toEqual({
      devServer: 'http://localhost:8050/',
      clients: [
        { id: 'tab1', playerId: 'p1' },
      ],
    })
    const empty = await connect({
      [bridge]: { clients: [] },
    })
    expect((await empty.call('list_clients')).data.note).toContain('No game tab is open')
  })

  it('asks the auto tab unless a client id is given, passing filters', async () => {
    const { call, calls } = await connect({
      [`${bridge}/auto/status`]: { fps: 60 },
      [`${bridge}/tab%202/entities`]: { total: 0, entities: [] },
    })

    expect((await call('client_status')).data).toEqual({ fps: 60 })

    await call('client_entities', {
      clientId: 'tab 2',
      type: 'Rock',
      near: { x: 1, y: 2, z: 3 },
      limit: 5,
    })
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      type: 'Rock',
      near: '1,2,3',
      limit: '5',
      offset: '0',
    })
  })

  it('filters client logs by console level', async () => {
    const entries = [
      {
        id: 1,
        timestamp: 0,
        level: 'log',
        message: 'hello',
      },
      {
        id: 2,
        timestamp: 0,
        level: 'warn',
        message: 'careful',
      },
      {
        id: 3,
        timestamp: 0,
        level: 'debug',
        message: 'noise',
      },
      {
        id: 4,
        timestamp: 0,
        level: 'error',
        message: 'Uncaught TypeError',
      },
    ]
    const { call } = await connect({
      [`${bridge}/auto/logs`]: { entries, latestId: 4 },
    })

    expect((await call<Entries>('client_logs', { level: 'info' })).data.entries.map(e => e.id)).toEqual([1, 2, 4])
    expect((await call<Entries>('client_logs', { contains: 'typeerror' })).data.entries.map(e => e.id)).toEqual([4])
  })

  it('returns a screenshot as an image', async () => {
    const { client } = await connect({
      [`${bridge}/auto/screenshot`]: {
        mimeType: 'image/jpeg',
        width: 640,
        height: 360,
        data: 'QUJD',
      },
    })

    const result = await client.callTool({
      name: 'client_screenshot',
      arguments: { maxWidth: 640 },
    }) as ToolResult
    expect(result.content[0]).toEqual({ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' })
    expect(result.content[1].text).toBe('640x360 image/jpeg')
  })

  it('compares an entity on the server and a client', async () => {
    const at = (x: number) => ({ x, y: 0, z: 0 })
    const { call } = await connect({
      '/api/game/dev/entities/p1': {
        entity: {
          id: 'p1',
          position: at(10),
          rotation: at(0),
          scale: at(1),
          serialized: { id: 'p1', health: 90, $typeName: 'Player' },
        },
      },
      [`${bridge}/auto/entity`]: {
        entity: {
          id: 'localPlayer',
          position: at(10.5),
          rotation: at(0),
          scale: at(1),
          serialized: { id: 'localPlayer', health: 100, $typeName: 'Player' },
        },
      },
    })

    const { data } = await call<{ server: { serialized?: unknown } } & Record<string, unknown>>('compare_entity', { id: 'p1' })
    expect(data.clientId).toBe('localPlayer')
    expect(data.positionDelta).toEqual({ x: 0.5, y: 0, z: 0, length: 0.5 })
    expect(data.differentFields).toEqual([
      { field: 'health', server: 90, client: 100 },
    ])
    expect(data.server.serialized).toBeUndefined()
  })

  it('explains an entity that exists on one side only', () => {
    const entity = {
      id: 'a',
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    }

    expect(compareEntities('a', entity, null).note).toContain('Only the server has it')
    expect(compareEntities('a', null, entity).note).toContain('Only the client has it')
    expect(compareEntities('a', null, null).note).toBe('Neither side has this entity')
  })

  it('explains a dev server without the bridge, and passes on bridge errors', async () => {
    const { call } = await connect({
      [bridge]: () => new Response('<html></html>', {
        headers: { 'content-type': 'text/html' },
      }),
      [`${bridge}/auto/status`]: () => Response.json({ error: '2 game tabs are open, pick one by id: a, b' }, { status: 409 }),
    })

    const noBridge = await call('list_clients')
    expect(noBridge.isError).toBe(true)
    expect(noBridge.text).toContain('--client-url')

    const ambiguous = await call('client_status')
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.text).toBe('2 game tabs are open, pick one by id: a, b')
  })

  it('asks a separate client URL when given', async () => {
    const { fetch, calls } = fakeFetch({
      '/vite/__mavonengine/clients': { clients: [] },
    })
    const gameServer = new GameServerClient({ url: 'http://localhost:8050', clientUrl: 'http://localhost:5173/vite', fetch })

    await gameServer.clients()
    expect(calls[0]!.href).toBe('http://localhost:5173/vite/__mavonengine/clients')
  })
})

describe('network tools', () => {
  const bridge = '/__mavonengine/clients'
  const record = (id: number, timestamp: number, extra: Record<string, unknown> = {}) => ({
    id,
    timestamp,
    kind: 'packet',
    type: 'sv_state',
    hasPayload: true,
    ...extra,
  })

  it('lists the server\'s packets, passing the filters on', async () => {
    const { call, calls } = await connect({
      '/api/game/dev/net/packets': {
        enabled: true,
        latestId: 9,
        matched: 1,
        records: [
          record(9, 0, {
            direction: 'out',
            peer: 'p1',
            bytes: 120,
            tick: 4,
          }),
        ],
      },
    })

    const { data } = await call('network_packets', {
      peer: 'p1',
      direction: 'out',
      type: 'sv_state',
      afterId: 3,
      limit: 10,
    })

    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      peer: 'p1',
      direction: 'out',
      type: 'sv_state',
      after: '3',
      limit: '10',
    })
    expect(data).toEqual({
      latestId: 9,
      matched: 1,
      records: [
        {
          id: 9,
          kind: 'packet',
          type: 'sv_state',
          hasPayload: true,
          direction: 'out',
          peer: 'p1',
          bytes: 120,
          tick: 4,
          time: '1970-01-01T00:00:00.000Z',
        },
      ],
    })
  })

  it('says when a side records nothing', async () => {
    const { call } = await connect({
      '/api/game/dev/net/packets': {
        enabled: false,
        latestId: 0,
        matched: 0,
        records: [],
      },
    })
    expect((await call('network_packets')).data.note).toContain('Nothing is being recorded')
  })

  it('shows one packet with its payload and explains a missing one', async () => {
    const { call } = await connect({
      '/api/game/dev/net/packets/9': {
        record: {
          ...record(9, 0),
          payload: { tick: 4, entities: [] },
        },
      },
      '/api/game/dev/net/packets/1': { record: null },
    })

    expect((await call('network_packet', { id: 9 })).data.payload).toEqual({ tick: 4, entities: [] })
    const missing = await call('network_packet', { id: 1 })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('No record 1')
  })

  it('explains that the network tools need a development server', async () => {
    const { call } = await connect({})
    const result = await call('network_sync')
    expect(result.isError).toBe(true)
    expect(result.text).toContain('NODE_ENV=production')
  })

  it('reads the state sync, for everyone or as one player', async () => {
    const sync = {
      tick: 40,
      syncDistance: 100,
      players: [
        {
          id: 'p1',
          tracked: ['p1', 'rock'],
        },
        {
          id: 'p2',
          tracked: ['p2'],
        },
      ],
      editors: [],
      entities: [
        { id: 'p1' },
        { id: 'p2' },
        { id: 'rock' },
      ],
    }
    const { call } = await connect({ '/api/game/dev/net/sync': sync })

    expect((await call('network_sync')).data).toEqual(sync)
    expect((await call('network_sync', { includeEntities: false })).data).toMatchObject({ tick: 40, entityCount: 3, players: sync.players })

    const asPlayer = (await call('network_sync', { player: 'p2' })).data
    expect(asPlayer.player).toEqual({
      id: 'p2',
      tracked: ['p2'],
    })
    expect(asPlayer.entities).toEqual([
      { id: 'p1', tracked: false },
      { id: 'p2', tracked: true },
      { id: 'rock', tracked: false },
    ])

    const unknown = await call('network_sync', { player: 'nope' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('Players: p1, p2')
  })

  it('lists and shows a tab\'s packets', async () => {
    const { call, calls } = await connect({
      [`${bridge}/auto/packets`]: {
        enabled: true,
        latestId: 2,
        matched: 1,
        records: [
          record(2, 0, { direction: 'in' }),
        ],
      },
      [`${bridge}/tab1/packet`]: {
        record: {
          ...record(2, 0),
          payload: { tick: 1 },
        },
      },
    })

    expect((await call('client_packets', { kind: 'packet' })).data.records).toMatchObject([
      { id: 2, direction: 'in' },
    ])
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({ kind: 'packet', after: '0', limit: '50' })

    expect((await call('client_packet', { id: 2, clientId: 'tab1' })).data.payload).toEqual({ tick: 1 })
    expect(calls.at(-1)!.searchParams.get('id')).toBe('2')
  })

  it('merges both sides of one client into a timeline', async () => {
    const now = Date.now()
    const { call, calls } = await connect({
      [`${bridge}/auto/network`]: {
        network: { playerId: 'p1', pingMs: 20 },
      },
      '/api/game/dev/net/packets': {
        latestId: 4,
        matched: 4,
        records: [
          record(1, now - 60000, { direction: 'out' }),
          record(2, now - 300, { direction: 'out', tick: 7 }),
          record(3, now - 200, { type: 'pong', direction: 'out' }),
          record(4, now - 100, { kind: 'event', type: 'sync_leave' }),
        ],
      },
      [`${bridge}/auto/packets`]: {
        latestId: 2,
        matched: 2,
        records: [
          record(1, now - 280, { direction: 'in', tick: 7 }),
          record(2, now - 250, { type: 'command', direction: 'out', sequenceId: 3 }),
        ],
      },
    })

    const { data } = await call<{ entries: { side: string, type: string, direction?: string }[] }>('network_timeline')

    expect(calls.find(url => url.pathname === '/api/game/dev/net/packets')!.searchParams.get('peer')).toBe('p1')
    expect(data).toMatchObject({ playerId: 'p1', pingMs: 20, matched: 4 })
    expect(data.entries.map(e => [e.side, e.type, e.direction])).toEqual([
      ['server', 'sv_state', 'out'],
      ['client', 'sv_state', 'in'],
      ['client', 'command', 'out'],
      ['server', 'sync_leave', undefined],
    ])

    expect((await call('network_timeline', { includePings: true })).data.matched).toBe(5)
    await call('network_timeline', { eventsOnly: true })
    expect(calls.at(-1)!.searchParams.get('kind')).toBe('event')
  })

  it('explains a tab that is not connected', async () => {
    const { call } = await connect({
      [`${bridge}/auto/network`]: { network: null },
    })
    const result = await call('network_timeline')
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not connected')
  })

  it('orders records with the same time server first', () => {
    const merged = mergeTimeline([
      record(5, 100),
      record(6, 100),
    ], [
      record(1, 100),
      record(2, 50),
    ])
    expect(merged.map(r => [r.side, r.id])).toEqual([
      ['client', 2],
      ['server', 5],
      ['server', 6],
      ['client', 1],
    ])
  })
})

describe('plugin tools', () => {
  const installed = {
    plugins: [
      {
        package: '@mavonengine/chat',
        enabled: true,
        installed: true,
        runningOnServer: true,
        version: '0.0.1',
        target: 'both',
        declaredPrefabs: [],
        usedPrefabs: [],
      },
      {
        package: 'ghost',
        enabled: true,
        installed: false,
        runningOnServer: false,
        problem: 'Listed in mavonengine.json but not installed',
        declaredPrefabs: [],
        usedPrefabs: [],
      },
    ],
  }
  const routes = {
    routes: [
      {
        method: 'GET',
        path: '/api/game/health',
        source: 'engine',
        devOnly: false,
      },
      {
        method: 'GET',
        path: '/api/chat/messages',
        source: 'plugin',
        plugin: '@mavonengine/chat',
        devOnly: false,
        summary: 'The recent chat messages',
        auth: 'The admin token',
      },
      {
        method: 'POST',
        path: '/api/chat/mutes',
        source: 'plugin',
        plugin: '@mavonengine/chat',
        devOnly: false,
        summary: 'Mute a player',
      },
      {
        method: 'GET',
        path: '/other',
        source: 'plugin',
        plugin: 'other',
        devOnly: false,
      },
    ],
  }
  const list = {
    version: 1,
    plugins: [
      {
        package: '@mavonengine/http-monitoring',
        name: 'HTTP Monitoring',
        description: 'The dashboard in the browser',
        target: 'server',
        engine: '>=0.0.22',
        homepage: 'https://example.com/monitoring',
        readme: 'https://plugins.test/monitoring/README.md',
      },
      {
        package: '@mavonengine/chat',
        name: 'Chat',
        description: 'In-game text chat',
        target: 'both',
        readme: 'https://plugins.test/chat/README.md',
      },
      { package: 'bare' },
    ],
  }
  const web = {
    '/plugins.json': list,
    '/chat/README.md': () => new Response('# @mavonengine/chat\n\nText chat.'),
  }

  it('lists the project\'s plugins with the endpoints each registered', async () => {
    const { call } = await connect({ '/api/game/plugins': installed, '/api/game/routes': routes })

    const { data } = await call('list_plugins')

    expect(data.plugins).toEqual([
      {
        ...installed.plugins[0],
        endpoints: [
          {
            method: 'GET',
            path: '/api/chat/messages',
            devOnly: false,
            summary: 'The recent chat messages',
          },
          {
            method: 'POST',
            path: '/api/chat/mutes',
            devOnly: false,
            summary: 'Mute a player',
          },
        ],
      },
      { ...installed.plugins[1], endpoints: [] },
    ])
  })

  it('still lists the plugins of a server that doesn\'t list its endpoints, and says so when it lists neither', async () => {
    const withoutRoutes = await connect({ '/api/game/plugins': installed })
    expect((await withoutRoutes.call<{ plugins: { package: string, endpoints?: unknown }[] }>('list_plugins')).data.plugins.map(plugin => [plugin.package, plugin.endpoints])).toEqual([
      ['@mavonengine/chat', null],
      ['ghost', null],
    ])

    const older = await connect({})
    const { isError, text } = await older.call('list_plugins')
    expect(isError).toBe(true)
    expect(text).toContain('GET /api/game/plugins')
  })

  it('lists the plugins that can be installed, with how, and which the project has', async () => {
    const { call, webCalls } = await connect({ '/api/game/plugins': installed, '/api/game/routes': routes }, undefined, web)

    const { data } = await call<{ projectPlugins: unknown, plugins: { package: string, inProject: boolean }[] }>('available_plugins')

    expect(webCalls.map(url => url.href)).toEqual([PLUGIN_LIST])
    expect(data).toEqual({
      source: PLUGIN_LIST,
      projectPlugins: 'known',
      plugins: [
        {
          package: '@mavonengine/http-monitoring',
          name: 'HTTP Monitoring',
          description: 'The dashboard in the browser',
          runsOn: 'server',
          engine: '>=0.0.22',
          homepage: 'https://example.com/monitoring',
          hasReadme: true,
          inProject: false,
          install: 'npx @mavonengine/cli install @mavonengine/http-monitoring',
        },
        {
          package: '@mavonengine/chat',
          name: 'Chat',
          description: 'In-game text chat',
          runsOn: 'both',
          hasReadme: true,
          inProject: true,
          install: 'npx @mavonengine/cli install @mavonengine/chat',
        },
        {
          package: 'bare',
          name: 'bare',
          hasReadme: false,
          inProject: false,
          install: 'npx @mavonengine/cli install bare',
        },
      ],
    })
  })

  it('lists them without a running game server, not knowing what the project has', async () => {
    const { call } = await connect({}, undefined, web)

    const { data } = await call<{ projectPlugins: unknown, plugins: { package: string, inProject: boolean }[] }>('available_plugins')

    expect(data.projectPlugins).toContain('unknown')
    expect(data.plugins.map(plugin => [plugin.package, plugin.inProject])).toEqual([
      ['@mavonengine/http-monitoring', null],
      ['@mavonengine/chat', null],
      ['bare', null],
    ])
  })

  it('reads the readme of a plugin on the list', async () => {
    const { client, webCalls } = await connect({}, undefined, web)

    const result = await client.callTool({
      name: 'plugin_readme',
      arguments: { package: '@mavonengine/chat' },
    }) as { isError?: boolean, content: { text: string }[] }

    expect(result.isError).toBeFalsy()
    expect(result.content[0]!.text).toBe('# @mavonengine/chat\n\nText chat.')
    expect(webCalls.map(url => url.href)).toEqual([PLUGIN_LIST, 'https://plugins.test/chat/README.md'])
  })

  it('says what is wrong when there is no readme to read', async () => {
    const { call } = await connect({}, undefined, web)

    const unknown = await call('plugin_readme', { package: 'nope' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toBe('nope is not on the list of plugins. It has: @mavonengine/http-monitoring, @mavonengine/chat, bare')

    const without = await call('plugin_readme', { package: 'bare' })
    expect(without.text).toBe('The list has no readme for bare')

    // Listed, but its readme is gone
    const missing = await call('plugin_readme', { package: '@mavonengine/http-monitoring' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('was not found')

    const offline = await connect({}, undefined, {})
    expect((await offline.call('available_plugins')).text).toBe(`${PLUGIN_LIST} was not found`)
  })

  it('leaves out the tools that read the list when told to, and keeps the project\'s plugins', async () => {
    const { client } = await connect({}, undefined, false)

    const names = (await client.listTools()).tools.map(tool => tool.name)

    expect(names).toContain('list_plugins')
    expect(names).not.toContain('available_plugins')
    expect(names).not.toContain('plugin_readme')
  })
})

describe('database tools', () => {
  const overview = {
    provider: '@mavonengine/sqlite',
    tables: [
      {
        name: 'auth_accounts',
        plugin: '@mavonengine/auth',
        rows: 2,
        columns: [
          { name: 'id', type: 'varchar', nullable: false },
        ],
      },
      {
        name: 'chat_mutes',
        plugin: '@mavonengine/chat',
        rows: 1,
        columns: [
          { name: 'account_id', type: 'varchar', nullable: false },
        ],
      },
    ],
    migrations: [
      {
        plugin: '@mavonengine/chat',
        table: 'chat__migrations',
        applied: [
          { name: '001_init', executedAt: '2026-11-15T00:00:00.000Z' },
        ],
      },
    ],
  }

  it('lists the tables of the database plugin, filtered by name', async () => {
    const { call } = await connect({ '/api/game/database': overview })

    const all = (await call<{ tables: { name: string }[] } & Record<string, unknown>>('database_overview')).data
    expect(all.provider).toBe('@mavonengine/sqlite')
    expect(all.tables.map((t: { name: string }) => t.name)).toEqual(['auth_accounts', 'chat_mutes'])
    expect(all.migrations).toHaveLength(1)

    expect((await call<{ tables: { name: string }[] }>('database_overview', { table: 'CHAT' })).data.tables.map(t => t.name)).toEqual(['chat_mutes'])
  })

  it('says how to get a database when the project has no database plugin', async () => {
    const { call } = await connect({
      '/api/game/database': { provider: null, tables: [], migrations: [] },
    })

    expect((await call('database_overview')).data.note).toMatch(/install @mavonengine\/sqlite/)
  })

  it('reads a page of a table, without the values of secret columns', async () => {
    const { call, calls } = await connect({
      '/api/game/database/tables/auth_identities': {
        table: 'auth_identities',
        columns: [
          { name: 'provider' },
          { name: 'external_id' },
          { name: 'secret' },
        ],
        rows: [
          { provider: 'password', external_id: 'ada', secret: 'scrypt$16384$8$1$salt$key' },
          { provider: 'discord', external_id: '123', secret: null },
        ],
        total: 2,
        offset: 0,
        limit: 10,
      },
      '/api/game/database/tables/auth_sessions': {
        table: 'auth_sessions',
        columns: [
          { name: 'token_hash' },
          { name: 'account_id' },
        ],
        rows: [
          { token_hash: 'abc', account_id: 'acc-1' },
        ],
        total: 1,
        offset: 0,
        limit: 50,
      },
    })

    const identities = (await call('database_rows', { table: 'auth_identities', limit: 10 })).data
    expect(String(calls.at(-1))).toBe('http://localhost:8050/api/game/database/tables/auth_identities?offset=0&limit=10')
    expect(identities.redacted).toEqual(['secret'])
    expect(identities.rows).toEqual([
      { provider: 'password', external_id: 'ada', secret: '[redacted]' },
      // Nothing to hide in an empty value: null says there is no password
      { provider: 'discord', external_id: '123', secret: null },
    ])
    expect(JSON.stringify(identities)).not.toContain('scrypt')

    const sessions = (await call('database_rows', { table: 'auth_sessions' })).data
    expect(sessions.rows).toEqual([
      { token_hash: '[redacted]', account_id: 'acc-1' },
    ])
  })

  it('leaves rows of ordinary tables as they are', async () => {
    const { call } = await connect({
      '/api/game/database/tables/chat_mutes': {
        table: 'chat_mutes',
        columns: [
          { name: 'account_id' },
          { name: 'until' },
        ],
        rows: [
          { account_id: 'acc-1', until: null },
        ],
        total: 1,
        offset: 0,
        limit: 50,
      },
    })

    const page = (await call('database_rows', { table: 'chat_mutes' })).data
    expect(page).not.toHaveProperty('redacted')
    expect(page.rows).toEqual([
      { account_id: 'acc-1', until: null },
    ])
  })

  it('explains a missing table, a missing admin token and an older server', async () => {
    const { call } = await connect({
      '/api/game/database/tables/nope': () => new Response('', { status: 404 }),
      '/api/game/database': () => new Response('', { status: 401 }),
    })

    expect((await call('database_rows', { table: 'nope' })).text).toBe('There is no table "nope". database_overview lists them')
    expect((await call('database_overview')).text).toMatch(/admin token/)

    const older = await connect({})
    expect((await older.call('database_overview')).text).toMatch(/without GET \/api\/game\/database/)
  })
})

describe('parseMcpArgs', () => {
  it('builds the server URL from host and port, or takes --url', () => {
    const fromPort = parseMcpArgs(['--port', '9000'], {})
    expect(fromPort !== 'help' && fromPort.client.url).toBe('http://localhost:9000/')

    const fromIpv6 = parseMcpArgs(['--host', '::1'], {})
    expect(fromIpv6 !== 'help' && fromIpv6.client.url).toBe('http://[::1]:8050/')

    const fromUrl = parseMcpArgs(['--url', 'https://game.example.com/prefix'], {})
    expect(fromUrl !== 'help' && fromUrl.client.url).toBe('https://game.example.com/prefix/')
    expect(fromUrl !== 'help' && fromUrl.client.clientUrl).toBe('https://game.example.com/prefix/')

    const vite = parseMcpArgs(['--client-url', 'http://localhost:5173'], {})
    expect(vite !== 'help' && vite.client.clientUrl).toBe('http://localhost:5173/')
    expect(() => parseMcpArgs(['--client-url', 'nope'], {})).toThrow('Invalid --client-url')
  })

  it('reads the list of plugins from GitHub, or from where it is told, or not at all', () => {
    const options = (args: string[], env: Record<string, string> = {}) => {
      const parsed = parseMcpArgs(args, env)
      if (parsed === 'help')
        throw new Error('unexpected help')
      return parsed
    }

    expect(options([]).pluginsUrl).toBe('https://raw.githubusercontent.com/MavonEngine/Core/main/plugins.json')
    expect(options([], { MAVONENGINE_PLUGINS_URL: 'https://example.com/fork.json' }).pluginsUrl).toBe('https://example.com/fork.json')
    expect(options(['--plugins-url', 'https://example.com/mine.json'], { MAVONENGINE_PLUGINS_URL: 'https://example.com/fork.json' }).pluginsUrl).toBe('https://example.com/mine.json')
    expect(options(['--no-plugin-list']).pluginsUrl).toBe(false)
    // The docs tools are a separate switch
    expect(options(['--no-plugin-list']).docsUrl).not.toBe(false)
    expect(() => parseMcpArgs(['--plugins-url', 'nope'], {})).toThrow('Invalid --plugins-url')
  })

  it('rejects bad input and shows help', () => {
    expect(() => parseMcpArgs(['--port', '0'], {})).toThrow('--port')
    expect(() => parseMcpArgs(['--url', 'nope'], {})).toThrow('Invalid --url')
    expect(() => parseMcpArgs(['--bogus'], {})).toThrow()
    expect(parseMcpArgs(['-h'], {})).toBe('help')
  })
})

describe('writeMcpConfig', () => {
  let dir: string
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function setup() {
    dir = mkdtempSync(join(tmpdir(), 'mavonengine-mcp-'))
    return join(dir, '.mcp.json')
  }

  it('writes a new .mcp.json', () => {
    const file = setup()

    expect(writeMcpConfig(dir)).toBe(true)
    expect(readJson(file)).toEqual({
      mcpServers: {
        mavonengine: {
          command: 'npx',
          args: ['-y', '@mavonengine/cli', 'mcp'],
        },
      },
    })
  })

  it('keeps other servers and an existing entry', () => {
    const file = setup()
    writeFileSync(file, JSON.stringify({
      mcpServers: {
        other: { command: 'x' },
      },
    }))

    expect(writeMcpConfig(dir)).toBe(true)
    expect(Object.keys(readJson(file).mcpServers!)).toEqual(['other', 'mavonengine'])

    writeFileSync(file, JSON.stringify({
      mcpServers: {
        mavonengine: { command: 'custom' },
      },
    }))
    expect(writeMcpConfig(dir)).toBe(false)
    expect(readJson(file).mcpServers!.mavonengine!.command).toBe('custom')
  })

  it('leaves a file it cannot read alone', () => {
    const file = setup()
    writeFileSync(file, '{ not json')

    expect(writeMcpConfig(dir)).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })
})
