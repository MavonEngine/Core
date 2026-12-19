import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import authPlugin from '@mavonengine/auth/server'
import { identityOf } from '@mavonengine/core/Networking/identity'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { COOKIE } from '../src/server'
import { memoryDb } from './memoryDb'

/** The session /complete answers with */
interface Session { token: string, account: { id: string, name: string, guest?: boolean } }

const AUTH = '@mavonengine/auth'
const SECRET = 'fake-client-secret'

const closers: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const close of closers.splice(0).reverse())
    await close()
  vi.unstubAllEnvs()
})

async function listen(app: express.Express): Promise<string> {
  const listening = app.listen(0)
  await new Promise(resolve => listening.once('listening', resolve))
  closers.push(() => new Promise<void>(resolve => listening.close(() => resolve())))
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`
}

/** A provider: it gives the code `code-<user>` a token, and the token its user */
async function fakeProvider(users: Record<string, Record<string, unknown>>) {
  const app = express()
  const tokenRequests: Record<string, string>[] = []
  let broken = false
  app.post('/token', express.urlencoded({ extended: false }), (req, res) => {
    const body = req.body as Record<string, string>
    tokenRequests.push(body)
    const user = String(body.code).replace('code-', '')
    if (broken || body.client_secret !== SECRET || !users[user]) {
      res.status(400).json({ error: 'invalid_grant', error_description: 'Bad code' })
      return
    }
    res.json({ access_token: `token-${user}`, token_type: 'Bearer' })
  })
  app.get('/user', (req, res) => {
    const user = users[String(req.headers.authorization).replace('Bearer token-', '')]
    if (!user) {
      res.status(401).json({ error: 'invalid_token' })
      return
    }
    res.json(user)
  })
  const url = await listen(app)
  return {
    url,
    tokenRequests,
    break: () => {
      broken = true
    },
  }
}

const USERS = {
  ada: {
    sub: 'g-1',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    email_verified: true,
  },
  bob: {
    sub: 'g-2',
    name: 'Bob',
    email: 'bob@example.com',
    email_verified: false,
  },
}

/** The auth plugin on a database and this plugin next to it, with their routes on a real HTTP port */
async function started({ options = {}, appUrl, users = USERS }: { options?: Record<string, unknown>, appUrl?: string, users?: Record<string, Record<string, unknown>> } = {}) {
  const provider = await fakeProvider(users)
  vi.stubEnv('MAVONENGINE_OAUTH_FAKE_CLIENT_SECRET', SECRET)

  const db = memoryDb()
  await runPluginMigrations(db, AUTH, authPlugin.migrations)
  const server = {}
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const authCtx = {
    package: AUTH,
    options: { guests: true },
    server,
    logger,
    db,
    requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
    table: (name: string) => tableName(AUTH, name),
    identity: identityOf,
    plugin: () => undefined,
  } as unknown as ServerPluginContext
  await authPlugin.setup(authCtx)
  const auth = authPlugin.api(authCtx)

  const ctx = {
    package: '@mavonengine/oauth',
    options: {
      providers: {
        fake: {
          name: 'Fake',
          clientId: 'fake-client',
          authorizeUrl: `${provider.url}/authorize`,
          tokenUrl: `${provider.url}/token`,
          userUrl: `${provider.url}/user`,
          scopes: ['openid', 'email'],
        },
      },
      ...options,
    },
    server,
    logger,
    appUrl,
    plugin: (pkg: string) => pkg === AUTH
      ? auth
      : undefined,
  } as unknown as ServerPluginContext
  plugin.setup(ctx)

  const app = express()
  authPlugin.http(app, authCtx)
  plugin.http(app, ctx)
  const origin = await listen(app)
  const base = `${origin}/api/auth/oauth`
  closers.push(() => {
    plugin.destroy(ctx)
    authPlugin.destroy(authCtx)
  })

  async function start(body: Record<string, unknown> = {}, token?: string) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token)
      headers.Authorization = `Bearer ${token}`
    const res = await fetch(`${base}/fake/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    const json = await res.json() as { url?: string, error?: string }
    const setCookie = res.headers.get('set-cookie') ?? ''
    return {
      status: res.status,
      error: json.error,
      url: json.url
        ? new URL(json.url)
        : undefined,
      setCookie,
      cookie: setCookie.split(';')[0],
    }
  }

  /** The browser coming back from the provider. Resolves with where it is sent on to */
  async function callback(query: Record<string, string>, cookie?: string) {
    const res = await fetch(`${base}/fake/callback?${new URLSearchParams(query)}`, {
      redirect: 'manual',
      headers: cookie
        ? { Cookie: cookie }
        : {},
    })
    return {
      status: res.status,
      location: res.headers.get('location'),
    }
  }

  async function complete(cookie?: string) {
    const res = await fetch(`${base}/complete`, {
      method: 'POST',
      headers: cookie
        ? { Cookie: cookie }
        : {},
    })
    return {
      status: res.status,
      body: await res.json() as Session,
      setCookie: res.headers.get('set-cookie'),
    }
  }

  /** A whole login as `user`, up to the session the page gets */
  async function login(user: string, body: Record<string, unknown> = {}, token?: string) {
    const begun = await start(body, token)
    const returned = await callback({
      code: `code-${user}`,
      state: begun.url!.searchParams.get('state')!,
    }, begun.cookie)
    const done = await complete(begun.cookie)
    return { ...returned, session: done.body, status: done.status }
  }

  async function guest() {
    const res = await fetch(`${origin}/api/auth/guest`, { method: 'POST' })
    return await res.json() as { token: string, account: { id: string, name: string, guest?: boolean } }
  }

  return {
    auth,
    provider,
    logger,
    origin,
    base,
    start,
    callback,
    complete,
    login,
    guest,
  }
}

describe('oauth server', () => {
  it('lists the providers that are set up', async () => {
    const { base } = await started()

    const res = await fetch(`${base}/providers`)

    expect(await res.json()).toEqual({
      providers: [
        { id: 'fake', name: 'Fake' },
      ],
    })
  })

  it('sends the browser to the provider with a state, PKCE and a cookie only this browser has', async () => {
    const { start, origin, provider } = await started()

    const { status, url, setCookie, cookie } = await start({ returnTo: '/play' })

    expect(status).toBe(200)
    expect(`${url!.origin}${url!.pathname}`).toBe(`${provider.url}/authorize`)
    expect(Object.fromEntries(url!.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'fake-client',
      redirect_uri: `${origin}/api/auth/oauth/fake/callback`,
      scope: 'openid email',
      state: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
    })
    expect(cookie).toMatch(new RegExp(`^${COOKIE}=[\\w-]{43}$`))
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')
    expect(setCookie).toContain('Path=/api/auth/oauth')
    // http in development: a Secure cookie wouldn't come back
    expect(setCookie).not.toContain('Secure')
    // Neither names the other
    expect(url!.toString()).not.toContain(cookie.split('=')[1])
  })

  it('logs a new user in to a new account, and the same user in to the same account after', async () => {
    const { login, auth, provider, start } = await started()

    const first = await login('ada', { returnTo: '/play?room=3' })

    expect(first.status).toBe(200)
    expect(first.location).toBe('/play?room=3&oauth=fake')
    expect(first.session).toEqual({
      token: expect.any(String),
      account: {
        id: expect.any(String),
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        emailVerified: true,
      },
      expiresAt: expect.any(String),
    })
    expect((await auth.accountOf(first.session.token))?.id).toBe(first.session.account.id)

    // The provider got the secret and the verifier of the challenge it was sent
    const begun = await start()
    const [request] = provider.tokenRequests
    expect(request).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code-ada',
      client_id: 'fake-client',
      client_secret: SECRET,
    })
    expect(request.redirect_uri).toBe(begun.url!.searchParams.get('redirect_uri'))
    expect(createHash('sha256').update(request.code_verifier).digest('base64url')).toMatch(/^[\w-]{43}$/)

    const again = await login('ada')
    expect(again.session.account.id).toBe(first.session.account.id)
    expect(again.session.token).not.toBe(first.session.token)
    expect((await login('bob')).session.account).toMatchObject({ name: 'Bob', emailVerified: false })
  })

  it('sends the verifier that matches the challenge', async () => {
    const { start, callback, provider } = await started()

    const begun = await start()
    await callback({
      code: 'code-ada',
      state: begun.url!.searchParams.get('state')!,
    }, begun.cookie)

    const challenge = createHash('sha256').update(provider.tokenRequests[0].code_verifier).digest('base64url')
    expect(challenge).toBe(begun.url!.searchParams.get('code_challenge'))
  })

  it('refuses a callback from a browser that didn\'t start the login, and uses the state up', async () => {
    const { start, callback, complete, provider } = await started()
    const begun = await start({ returnTo: '/play' })
    const state = begun.url!.searchParams.get('state')!
    const other = await start()

    expect(await callback({ code: 'code-ada', state })).toEqual({ status: 303, location: '/?oauth_error=expired' })
    // Now even the right browser is too late
    expect((await callback({ code: 'code-ada', state }, begun.cookie)).location).toBe('/?oauth_error=expired')

    const second = await start()
    expect((await callback({
      code: 'code-ada',
      state: second.url!.searchParams.get('state')!,
    }, other.cookie)).location).toBe('/?oauth_error=expired')
    expect((await callback({ code: 'code-ada', state: 'made-up' }, begun.cookie)).location).toBe('/?oauth_error=expired')

    expect(provider.tokenRequests).toEqual([])
    expect((await complete(begun.cookie)).status).toBe(404)
  })

  it('hands the session out once, to the browser that logged in', async () => {
    const { start, callback, complete } = await started()
    const begun = await start()
    await callback({
      code: 'code-ada',
      state: begun.url!.searchParams.get('state')!,
    }, begun.cookie)

    expect((await complete()).status).toBe(404)
    expect((await complete(`${COOKIE}=${'x'.repeat(43)}`)).status).toBe(404)

    const done = await complete(begun.cookie)
    expect(done.status).toBe(200)
    expect(done.body.account.name).toBe('Ada Lovelace')
    expect(done.setCookie).toContain('Max-Age=0')

    expect((await complete(begun.cookie)).status).toBe(404)
  })

  it('only comes back to a page of the game', async () => {
    const { login } = await started()

    expect((await login('ada', { returnTo: 'https://evil.example/' })).location).toBe('/?oauth=fake')
    expect((await login('ada', { returnTo: '//evil.example/' })).location).toBe('/?oauth=fake')
    expect((await login('ada', { returnTo: '/\\evil.example' })).location).toBe('/?oauth=fake')
    expect((await login('ada', { returnTo: '/play?oauth_error=old#top' })).location).toBe('/play?oauth=fake')
  })

  it('says the player cancelled, and that a provider failed', async () => {
    const { start, callback, provider, logger } = await started()

    let begun = await start({ returnTo: '/menu' })
    expect((await callback({
      error: 'access_denied',
      state: begun.url!.searchParams.get('state')!,
    }, begun.cookie)).location).toBe('/menu?oauth_error=cancelled')

    provider.break()
    begun = await start({ returnTo: '/menu' })
    expect((await callback({
      code: 'code-ada',
      state: begun.url!.searchParams.get('state')!,
    }, begun.cookie)).location).toBe('/menu?oauth_error=provider')
    expect(logger.warn).toHaveBeenCalledWith('OAuth: Fake answered 400 for the token: invalid_grant (Bad code)')
    // The secret and the code stay out of the log
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(SECRET)
  })

  it('refuses a user the provider gives no id for', async () => {
    const { login, logger } = await started({
      users: {
        ada: { name: 'Ada' },
      },
    })

    expect((await login('ada')).location).toBe('/?oauth_error=provider')
    expect(logger.warn).toHaveBeenCalledWith('OAuth: Fake answered without the user\'s id (looked for sub, id)')
  })

  it('keeps a guest\'s account when it logs in', async () => {
    const { login, guest } = await started()
    const visitor = await guest()
    expect(visitor.account.guest).toBe(true)

    const { session } = await login('ada', {}, visitor.token)

    expect(session.account).toEqual({
      id: visitor.account.id,
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      emailVerified: true,
    })
  })

  it('logs a guest in to the account its login already has', async () => {
    const { login, guest } = await started()
    const existing = (await login('ada')).session.account
    const visitor = await guest()

    const { session, location } = await login('ada', {}, visitor.token)

    expect(location).toBe('/?oauth=fake')
    expect(session.account.id).toBe(existing.id)
  })

  it('adds a login to the logged in account only when asked to', async () => {
    const { login, start, auth } = await started()
    const mine = await auth.signIn('other', 'o-1', { name: 'Grace' })

    // Without `link`, a logged in player who logs in as someone else switches account
    const switched = await login('bob', {}, mine.token)
    expect(switched.session.account.id).not.toBe(mine.account.id)

    const linked = await login('ada', { link: true }, mine.token)
    expect(linked.session.account).toMatchObject({ id: mine.account.id, name: 'Grace' })
    expect((await login('ada')).session.account.id).toBe(mine.account.id)

    // Bob's login has its own account by now
    const taken = await login('bob', { link: true, returnTo: '/account' }, mine.token)
    expect(taken.location).toBe('/account?oauth_error=linked')
    expect(taken.status).toBe(404)

    expect(await start({ link: true })).toMatchObject({ status: 401, error: 'Log in first to add another login to the account' })
    expect((await start({ link: true }, 'not-a-session')).status).toBe(401)
  })

  it('turns a disabled account away', async () => {
    const { login, auth } = await started()
    const { session } = await login('ada')
    await auth.disable(session.account.id)

    const again = await login('ada')

    expect(again.location).toBe('/?oauth_error=disabled')
    expect(again.status).toBe(404)
  })

  it('builds the redirect URI from appUrl, and needs it in production', async () => {
    const withUrl = await started({ appUrl: 'https://mygame.example' })
    const begun = await withUrl.start()
    expect(begun.url!.searchParams.get('redirect_uri')).toBe('https://mygame.example/api/auth/oauth/fake/callback')
    expect(begun.setCookie).toContain('Secure')
    expect(withUrl.logger.info).toHaveBeenCalledWith('OAuth: players can log in with Fake. Its redirect URI is https://mygame.example/api/auth/oauth/fake/callback')

    vi.stubEnv('NODE_ENV', 'production')
    const without = await started()
    expect(await without.start()).toMatchObject({
      status: 503,
      error: expect.stringContaining('appUrl'),
    })
    expect(without.logger.error).toHaveBeenCalledWith(expect.stringContaining('set "appUrl"'))
  })

  it('answers 404 for a provider it doesn\'t have, and limits how many logins an address starts', async () => {
    const { base, start } = await started()

    expect((await fetch(`${base}/google/start`, { method: 'POST' })).status).toBe(404)

    for (let i = 0; i < 30; i++)
      expect((await start()).status).toBe(200)
    expect((await start()).status).toBe(429)
  })

  it('has no logins without the auth plugin', async () => {
    vi.stubEnv('MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET', SECRET)
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }
    const ctx = {
      package: '@mavonengine/oauth',
      options: {
        providers: {
          google: { clientId: 'id' },
        },
      },
      server: {},
      logger,
      plugin: () => undefined,
    } as unknown as ServerPluginContext
    plugin.setup(ctx)
    const app = express()
    plugin.http(app, ctx)
    const origin = await listen(app)

    const res = await fetch(`${origin}/api/auth/oauth/google/start`, { method: 'POST' })

    expect(res.status).toBe(503)
    expect(logger.error).toHaveBeenCalledWith('OAuth: no auth plugin, so nobody can log in through a provider. Install @mavonengine/auth')
  })
})
