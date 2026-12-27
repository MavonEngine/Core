import type { AddressInfo } from 'node:net'
import type { HttpServerOptions } from '../../../../src/Networking/Server/Http/HttpServer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HttpServer from '../../../../src/Networking/Server/Http/HttpServer'

const HTML = {
  headers: { Accept: 'text/html,*/*;q=0.8' },
}

let dir: string
let http: HttpServer

async function serve(options: HttpServerOptions = {}) {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  http = new HttpServer(logger as never, {
    health: () => ({}),
    snapshot: () => ({}),
  } as never, { port: 0, ...options })
  http.start()
  const listener = http.server!
  await new Promise(resolve => listener.once('listening', resolve))
  http.app.get('/broken', () => {
    throw new Error('secret <detail>')
  })
  http.app.get('/teapot', (_req, _res, next) => next(Object.assign(new Error('no'), { status: 418 })))
  http.serveClient()
  http.serveErrorPages()
  const { port } = listener.address() as AddressInfo
  return {
    logger,
    request: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mavonengine-errors-'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await new Promise(resolve => http.server?.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

describe('error pages', () => {
  it('answers unknown pages with the logo and links', async () => {
    const { request } = await serve()
    const res = await request('/wordpress/', HTML)
    const html = await res.text()

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(html).toContain('src="data:image/webp;base64,')
    expect(html).toContain('href="https://mavonengine.com/"')
    expect(html).toContain('href="https://mavonengine.com/getting-started"')
    // No game here to go back to
    expect(html).toContain('<a href="">')
    expect(html).not.toMatch(/\{\{|<!--/)
    expect((await request('/wp-login.php', HTML)).headers.get('content-type')).toContain('text/html')
  })

  it('keeps the short answer for the API, files and other methods', async () => {
    const { request } = await serve()
    for (const [path, init] of [
      ['/api/nope', HTML],
      ['/missing.png', {}],
      [
        '/wordpress/',
        { ...HTML, method: 'POST' },
      ],
    ] as const) {
      const res = await request(path, init)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('Page not found')
    }
  })

  it('shows and logs what a route threw, but not in production', async () => {
    const { request, logger } = await serve()
    const res = await request('/broken', HTML)
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('secret &lt;detail&gt;')
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('GET /broken failed: Error: secret'))

    vi.stubEnv('NODE_ENV', 'production')
    const html = await (await request('/broken', HTML)).text()
    expect(html).toContain('Something went wrong')
    expect(html).not.toContain('secret')
  })

  it('says the game isn\'t available while the client isn\'t built', async () => {
    const { request } = await serve({
      client: { root: dir },
    })
    expect((await request('/', HTML)).status).toBe(503)
    expect((await request('/wordpress/', HTML)).status).toBe(404)
  })

  it('answers refused admin logins with pages, and scripts with text', async () => {
    const { request } = await serve({ adminToken: 'secret' })
    const res = await request('/admin/', HTML)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('Basic')
    expect(res.headers.get('content-security-policy')).toBeNull()
    expect(await res.text()).toContain('<h1>Login required</h1>')
    expect(await (await request('/admin/')).text()).toBe('Login required\n')

    const wrong = {
      headers: { ...HTML.headers, Authorization: `Basic ${btoa('a:wrong')}` },
    }
    for (let i = 0; i < 10; i++)
      await request('/admin/', wrong)
    const locked = await request('/admin/', wrong)
    expect(locked.status).toBe(429)
    expect(locked.headers.get('retry-after')).toBeTruthy()
    expect(await locked.text()).toContain('Too many failed logins')
  })

  it('says why the admin panel is closed to other machines', async () => {
    const { request } = await serve()
    const res = await request('/admin/', {
      headers: { ...HTML.headers, 'X-Forwarded-For': '203.0.113.5' },
    })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('MAVONENGINE_ADMIN_TOKEN')
  })

  it('uses the project\'s pages, also for statuses the engine has none for', async () => {
    writeFileSync(join(dir, '404.html'), '<!-- {{ path }} --><p>{{ appName }}: {{ path }} {{ nope }}</p>')
    writeFileSync(join(dir, '418.html'), '<p>{{ status }} {{ message }}</p>')
    const { request } = await serve({
      appName: () => 'Space & Game',
      publishedFile: (path) => {
        const name = path.replace('errors/', '')
        return ['404.html', '418.html'].includes(name)
          ? join(dir, name)
          : undefined
      },
    })

    expect(await (await request('/a\'b?token=x', HTML)).text()).toBe('<p>Space &amp; Game: /a&#39;b </p>')
    const teapot = await request('/teapot', HTML)
    expect(teapot.status).toBe(418)
    expect(await teapot.text()).toBe('<p>418 I&#39;m a Teapot</p>')

    // Read again on every use
    writeFileSync(join(dir, '404.html'), 'changed')
    expect(await (await request('/x', HTML)).text()).toBe('changed')
  })

  it('falls back to the engine\'s page when the project\'s can\'t be read', async () => {
    const { request, logger } = await serve({
      publishedFile: () => dir,
    })
    expect(await (await request('/x', HTML)).text()).toContain('Page not found')
    expect(logger.warn).toHaveBeenCalled()
  })
})
