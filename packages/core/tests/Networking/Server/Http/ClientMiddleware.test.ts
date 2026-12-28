import type { Server as NodeServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HttpServerOptions } from '../../../../src/Networking/Server/Http/HttpServer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HttpServer from '../../../../src/Networking/Server/Http/HttpServer'

const health = {
  serverTime: 'now',
  uptime: 1,
  players: 0,
  world: { entities: 0 },
  physics: {},
}

const HTML = {
  headers: { Accept: 'text/html' },
}

let dir: string
let http: HttpServer

async function serve(options: HttpServerOptions = {}) {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const metrics = {
    health: () => health,
    snapshot: () => ({}),
  } as never

  http = new HttpServer(logger as never, metrics, { port: 0, ...options })
  http.start()
  const listener = http.server as NodeServer
  await new Promise(resolve => listener.once('listening', resolve))

  const served = http.serveClient()
  http.serveErrorPages()
  const { port } = listener.address() as AddressInfo

  return {
    served,
    logger,
    request: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mavonengine-client-'))
})

afterEach(async () => {
  await new Promise(resolve => http.server?.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

describe('serveClient', () => {
  it('serves nothing without client options', async () => {
    const { served, request } = await serve()

    expect(served).toBe(false)
    expect((await request('/')).status).toBe(404)
  })

  describe('built client', () => {
    beforeEach(() => {
      mkdirSync(join(dir, 'dist', 'assets'), { recursive: true })
      writeFileSync(join(dir, 'dist', 'index.html'), '<html>game</html>')
      writeFileSync(join(dir, 'dist', 'assets', 'app.js'), 'console.log(1)')
    })

    it('serves files from <root>/dist', async () => {
      const { served, request } = await serve({
        client: { root: dir },
      })

      expect(served).toBe(true)
      expect(await (await request('/assets/app.js')).text()).toBe('console.log(1)')
    })

    it('serves index.html for / and the declared routes only', async () => {
      const { request } = await serve({
        client: {
          root: dir,
          routes: ['/lobby/:id'],
        },
      })

      for (const path of [
        '/',
        '/?ref=mail',
        '/lobby/42',
        '/lobby/42/',
      ]) {
        const res = await request(path, HTML)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('<html>game</html>')
      }
      for (const path of [
        '/wordpress/',
        '/wordpress',
        '/lobby',
        '/lobby/42/x',
        '/assets',
        '/%E0%A4%A',
      ])
        expect((await request(path, HTML)).status).toBeGreaterThanOrEqual(400)
    })

    it('serves index.html for every page with routes: true', async () => {
      const { request } = await serve({
        client: { root: dir, routes: true },
      })

      expect(await (await request('/any/where', HTML)).text()).toBe('<html>game</html>')
      expect((await request('/api/nope', HTML)).status).toBe(404)
    })

    it('serves the client\'s other HTML files without their extension', async () => {
      writeFileSync(join(dir, 'dist', 'about.html'), '<html>about</html>')
      const { request } = await serve({
        client: { root: dir },
      })

      expect(await (await request('/about', HTML)).text()).toBe('<html>about</html>')
    })

    it('leaves missing assets and api routes alone', async () => {
      const { request } = await serve({
        client: { root: dir },
      })

      expect((await request('/assets/missing.js')).status).toBe(404)
      expect((await request('/src/main.ts', {
        headers: { Accept: 'text/html' },
      })).status).toBe(404)
      expect((await request('/api/nope', {
        headers: { Accept: 'text/html' },
      })).status).toBe(404)
      expect(await (await request('/api/game/health')).json()).toEqual(health)
    })

    it('uses a custom dist directory', async () => {
      mkdirSync(join(dir, 'out'))
      writeFileSync(join(dir, 'out', 'index.html'), '<html>out</html>')
      const { request } = await serve({
        client: {
          root: dir,
          dist: join(dir, 'out'),
        },
      })

      expect(await (await request('/')).text()).toBe('<html>out</html>')
    })
  })

  it('warns when the client has not been built', async () => {
    const { served, logger } = await serve({
      client: { root: dir },
    })

    expect(served).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('No built client'))
  })

  it('serves the client source through Vite in dev mode', async () => {
    writeFileSync(join(dir, 'index.html'), '<html><body><script type="module" src="/main.js"></script></body></html>')
    writeFileSync(join(dir, 'main.js'), 'export const answer = 42')
    const { served, request } = await serve({
      client: {
        root: dir,
        dev: true,
        routes: ['/lobby/:id'],
      },
    })

    expect(served).toBe(true)

    const page = await (await request('/', {
      headers: { Accept: 'text/html' },
    })).text()
    expect(page).toContain('/@vite/client')

    expect(await (await request('/main.js')).text()).toContain('answer = 42')

    writeFileSync(join(dir, 'about.html'), '<html><body>about</body></html>')
    expect(await (await request('/about', HTML)).text()).toContain('about')
    expect((await request('/lobby/42', HTML)).status).toBe(200)
    const missing = await request('/wordpress/', HTML)
    expect(missing.status).toBe(404)
    expect(await missing.text()).toContain('Page not found')
    expect(await (await request('/api/game/health')).json()).toEqual(health)
  }, 20000)
})
