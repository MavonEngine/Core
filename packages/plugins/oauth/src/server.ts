import type { AuthHooks, SessionResponse } from '@mavonengine/auth/server'
import type { ServerPlugin, ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { Express, Request, RequestHandler, Response } from 'express'
import type { OAuthErrorCode, ProviderInfo, StartResponse } from './protocol'
import type { Profile, Provider } from './providers'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { describeError } from '@mavonengine/core/Utils/describeError'
import { registerOAuthNodes } from './nodes'
import { DEFAULT_PATH, DONE_PARAM, ERROR_PARAM, safeReturnTo } from './protocol'
import { parseProviders, profileFrom } from './providers'

export type { OAuthErrorCode, ProviderInfo, StartResponse } from './protocol'
export { clientIdEnv, PRESETS, secretEnv } from './providers'
export type { Profile, Provider, ProviderOptions } from './providers'

const AUTH_PACKAGE = '@mavonengine/auth'
const APP_URL_ENV = 'MAVONENGINE_APP_URL'

/** Cookie that ties a login to the browser that started it. It holds a random key, never a session */
export const COOKIE = 'mavonengine_oauth'

/** How long a player has at the provider's login page */
const FLOW_MS = 10 * 60_000
/** How long the page has to fetch its session once the browser is back */
const PENDING_MS = 60_000
/** How long a provider gets to answer */
const PROVIDER_TIMEOUT_MS = 10_000
/** Logins kept waiting at once, so starting them can't fill the memory */
const MAX_FLOWS = 10_000
/** Logins one address may start within `START_WINDOW_MS` */
const STARTS_PER_ADDRESS = 30
const START_WINDOW_MS = 10 * 60_000
const MAX_BODY_BYTES = 4 * 1024
const BEARER_RE = /^Bearer\s+(\S+)$/i
const TRAILING_SLASHES_RE = /\/+$/
const COOKIE_VALUE_RE = /^[\w-]{20,}$/

/** A request the plugin turns down, with the HTTP status that says why */
export class OAuthRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** A login that is at the provider's page */
interface Flow {
  provider: string
  /** PKCE: the provider only takes the code together with this */
  verifier: string
  /** Hash of the cookie of the browser that started it */
  browser: string
  redirectUri: string
  returnTo: string
  /** Account to link the provider's user to: the one that was logged in when it started */
  linkTo?: string
  /** That account was a guest: when the user has an account already, log in to that one instead of failing */
  guest: boolean
  expiresAt: number
}

interface OAuthState {
  ctx?: ServerPluginContext
  path: string
  providers: Map<string, Provider>
  /** By the `state` sent to the provider */
  flows: Map<string, Flow>
  /** Sessions of logins that worked, by the hash of the browser's cookie, until the page fetches them */
  pending: Map<string, { session: SessionResponse, expiresAt: number }>
  starts: Map<string, { count: number, resetAt: number }>
}

const states = new WeakMap<object, OAuthState>()

function stateOf(server: object): OAuthState {
  let state = states.get(server)
  if (!state) {
    state = {
      path: DEFAULT_PATH,
      providers: new Map(),
      flows: new Map(),
      pending: new Map(),
      starts: new Map(),
    }
    states.set(server, state)
  }
  return state
}

function random(): string {
  return randomBytes(32).toString('base64url')
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function forgetExpired(entries: Map<string, { expiresAt: number }>, now: number) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now)
      entries.delete(key)
  }
}

/** The accounts, or a 503 while the project has no auth plugin that runs */
function accounts(state: OAuthState): AuthHooks {
  const auth = state.ctx?.plugin?.<AuthHooks>(AUTH_PACKAGE)
  if (!auth?.running)
    throw new OAuthRequestError(503, 'Logging in is unavailable: the server has no accounts (install @mavonengine/auth with a database plugin)')
  return auth
}

function providerOf(state: OAuthState, req: Request): Provider {
  const provider = state.providers.get(String(req.params.provider))
  if (!provider)
    throw new OAuthRequestError(404, 'This server has no such login')
  return provider
}

/**
 * Where the provider sends the browser back to: under the game's `appUrl`, which is also what is registered with the
 * provider. Never the request's Host header in production, which whoever sends the request chooses
 */
function redirectUri(state: OAuthState, req: Request, provider: Provider): string {
  let base = state.ctx?.appUrl
  if (!base) {
    if (process.env.NODE_ENV === 'production')
      throw new OAuthRequestError(503, `Logging in is unavailable: set "appUrl" in mavonengine.json, or ${APP_URL_ENV}`)
    base = `${req.protocol}://${req.get('host') ?? 'localhost'}`
  }
  return `${base}${state.path}/${provider.id}/callback`
}

function cookieOf(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === COOKIE) {
      const value = part.slice(at + 1).trim()
      return COOKIE_VALUE_RE.test(value)
        ? value
        : undefined
    }
  }
  return undefined
}

/** Lax, so the provider's redirect back brings it along, and no other site's request does */
function setCookie(state: OAuthState, res: Response, value: string, secure: boolean) {
  res.append('Set-Cookie', `${COOKIE}=${value}; Path=${state.path}; HttpOnly; SameSite=Lax; Max-Age=${value
    ? Math.ceil((FLOW_MS + PENDING_MS) / 1000)
    : 0}${secure
    ? '; Secure'
    : ''}`)
}

function bearer(header: string | undefined): string | undefined {
  return header?.match(BEARER_RE)?.[1]
}

function readJson(req: Request): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
      if (body.length > MAX_BODY_BYTES) {
        reject(new OAuthRequestError(413, 'Body too large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        const parsed: unknown = body
          ? JSON.parse(body)
          : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('not an object')
        resolve(parsed as Record<string, unknown>)
      }
      catch {
        reject(new OAuthRequestError(400, 'Expected a JSON object'))
      }
    })
    req.on('error', reject)
  })
}

/** Registered symbol core reads a route's description from */
const ROUTE_DOC = Symbol.for('mavonengine.routeDoc')

function describe(doc: { summary: string, description?: string, params?: Record<string, string>, response?: string }): RequestHandler {
  const handler: RequestHandler = (_req, _res, next) => next()
  ;(handler as unknown as Record<symbol, unknown>)[ROUTE_DOC] = doc
  return handler
}

/** Run a route, answering an OAuthRequestError with its status and anything else with 500 */
function route(state: OAuthState, handle: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    handle(req, res).catch((err: unknown) => {
      if (err instanceof OAuthRequestError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      state.ctx?.logger?.error(`OAuth: ${req.method} ${req.path} failed: ${describeError(err)}`)
      res.status(500).json({ error: 'Something went wrong' })
    })
  }
}

/** Count a login started from `address`, or throw the 429 once it started too many */
function countStart(state: OAuthState, address: string, now: number) {
  const entry = state.starts.get(address)
  if (entry && entry.resetAt > now) {
    if (entry.count >= STARTS_PER_ADDRESS)
      throw new OAuthRequestError(429, 'Too many logins started, try again in a few minutes')
    entry.count++
    return
  }
  if (state.starts.size >= MAX_FLOWS) {
    for (const [key, other] of state.starts) {
      if (other.resetAt <= now)
        state.starts.delete(key)
    }
    if (state.starts.size >= MAX_FLOWS)
      state.starts.delete(state.starts.keys().next().value!)
  }
  state.starts.set(address, { count: 1, resetAt: now + START_WINDOW_MS })
}

/** A provider that didn't do its part: logged, and the player is only told to try again */
class ProviderError extends Error {}

async function providerJson(provider: Provider, what: string, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let res: globalThis.Response
  try {
    res = await fetch(url, {
      ...init,
      // A redirect would send the client secret or the access token on to wherever it points
      redirect: 'error',
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
  }
  catch (err) {
    throw new ProviderError(`${provider.name} could not be reached for ${what}: ${(err as Error)?.message ?? err}`)
  }

  const json: unknown = await res.json().catch(() => undefined)
  if (!res.ok || !json || typeof json !== 'object' || Array.isArray(json)) {
    // What a provider says went wrong, never the tokens of an answer that worked
    const data = (json ?? {}) as { error?: unknown, error_description?: unknown }
    const reason = typeof data.error === 'string'
      ? `: ${data.error}${typeof data.error_description === 'string'
        ? ` (${data.error_description})`
        : ''}`
      : ''
    throw new ProviderError(`${provider.name} answered ${res.status} for ${what}${reason}`.slice(0, 500))
  }
  return json as Record<string, unknown>
}

/** Exchange the code the provider sent the browser back with for who the user is */
async function userFor(provider: Provider, flow: Flow, code: string): Promise<Profile> {
  const tokens = await providerJson(provider, 'the token', provider.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: flow.redirectUri,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      code_verifier: flow.verifier,
    }).toString(),
  })
  if (typeof tokens.access_token !== 'string' || !tokens.access_token)
    throw new ProviderError(`${provider.name} answered without an access token`)

  const user = await providerJson(provider, 'the user', provider.userUrl, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: 'application/json',
    },
  })
  const profile = profileFrom(provider, user)
  if (!profile)
    throw new ProviderError(`${provider.name} answered without the user's id (looked for ${provider.fields.id.join(', ')})`)
  return profile
}

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | undefined)?.status
  return typeof status === 'number'
    ? status
    : undefined
}

/** Log the provider's user in to its account, linked to the account the login started from when it had one */
async function signIn(auth: AuthHooks, provider: Provider, flow: Flow, profile: Profile): Promise<SessionResponse> {
  const who = { name: profile.name, email: profile.email, emailVerified: profile.emailVerified }
  if (!flow.linkTo)
    return auth.signIn(provider.id, profile.id, who)
  try {
    return await auth.signIn(provider.id, profile.id, who, { linkTo: flow.linkTo })
  }
  catch (err) {
    // A guest whose login has an account already, or whose guest account is gone, plays on as that account
    const status = statusOf(err)
    if (flow.guest && (status === 409 || status === 404))
      return auth.signIn(provider.id, profile.id, who)
    throw err
  }
}

/** Send the browser back to the game's page, which reads how the login went from the query */
function back(res: Response, returnTo: string, param: string, value: string) {
  const url = new URL(returnTo, 'http://game.invalid')
  url.searchParams.delete(DONE_PARAM)
  url.searchParams.delete(ERROR_PARAM)
  url.searchParams.set(param, value)
  res.redirect(303, `${url.pathname}${url.search}`)
}

export function mountOAuthApi(app: Express, state: OAuthState) {
  const { path } = state
  const log = () => state.ctx?.logger

  app.get(`${path}/providers`, describe({
    summary: 'The logins this server takes, to make buttons of',
    response: '`{ providers }`, each with `id` and `name`',
  }), route(state, async (_req, res) => {
    const providers: ProviderInfo[] = [
      ...state.providers.values(),
    ].map(({ id, name }) => ({ id, name }))
    res.json({ providers })
  }))

  app.post(`${path}/complete`, describe({
    summary: 'Fetch the session of a login that just came back from its provider',
    description: 'Called by the page once the browser is back with `?oauth=<provider>`, within a minute and once. The browser is known by the cookie the login started with.',
    response: '`{ token, account, expiresAt }` like a login with a password. 404 when no login is waiting',
  }), route(state, async (req, res) => {
    const cookie = cookieOf(req)
    const browser = cookie && sha256(cookie)
    const entry = browser
      ? state.pending.get(browser)
      : undefined
    if (browser)
      state.pending.delete(browser)
    if (cookie)
      setCookie(state, res, '', req.secure)
    if (!entry || entry.expiresAt <= Date.now())
      throw new OAuthRequestError(404, 'No login is waiting: it took too long or was fetched already')
    res.json(entry.session)
  }))

  app.post(`${path}/:provider/start`, describe({
    summary: 'Start logging in through a provider',
    description: 'Send `{ "returnTo": "/play", "link": false }`, both optional: `returnTo` is the path of the game\'s page to come back to. Sent with the session of a guest (`Authorization: Bearer <token>`), the guest account becomes the provider\'s user\'s; with `link` and any session, the provider is added to that account as another way to log in.',
    params: { provider: 'Id of the provider, e.g. `google`' },
    response: '`{ url }`, the provider\'s login page to send the browser to. 404 for an unknown provider, 401 for `link` without a session, 429 after too many from one address',
  }), route(state, async (req, res) => {
    const provider = providerOf(state, req)
    const auth = accounts(state)
    const uri = redirectUri(state, req, provider)
    const now = Date.now()
    countStart(state, req.ip ?? req.socket.remoteAddress ?? '', now)

    const body = await readJson(req)
    const token = bearer(req.headers.authorization)
    const current = token
      ? await auth.accountOf(token)
      : undefined
    const account = current && !current.disabledAt
      ? current
      : undefined
    if (body.link === true && !account)
      throw new OAuthRequestError(401, 'Log in first to add another login to the account')

    forgetExpired(state.flows, now)
    forgetExpired(state.pending, now)
    if (state.flows.size >= MAX_FLOWS)
      throw new OAuthRequestError(503, 'Too many logins are under way, try again in a moment')

    const key = random()
    const cookie = random()
    const verifier = random()
    state.flows.set(key, {
      provider: provider.id,
      verifier,
      browser: sha256(cookie),
      redirectUri: uri,
      returnTo: safeReturnTo(body.returnTo),
      linkTo: account && (account.guest || body.link === true)
        ? account.id
        : undefined,
      guest: account?.guest === true,
      expiresAt: now + FLOW_MS,
    })

    const url = new URL(provider.authorizeUrl)
    for (const [name, value] of Object.entries(provider.params))
      url.searchParams.set(name, value)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', provider.clientId)
    url.searchParams.set('redirect_uri', uri)
    if (provider.scopes.length > 0)
      url.searchParams.set('scope', provider.scopes.join(' '))
    url.searchParams.set('state', key)
    url.searchParams.set('code_challenge', sha256(verifier))
    url.searchParams.set('code_challenge_method', 'S256')

    setCookie(state, res, cookie, uri.startsWith('https:'))
    res.json({
      url: url.toString(),
    } satisfies StartResponse)
  }))

  app.get(`${path}/:provider/callback`, describe({
    summary: 'Where a provider sends the browser back after its login page',
    description: 'Checks that the login was started by this browser, asks the provider who the user is and logs them in. Not for the game to call.',
    params: { provider: 'Id of the provider' },
    response: 'A redirect to the page the login started from, with `?oauth=<provider>` when it worked and `?oauth_error=<code>` when it didn\'t',
  }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    // The page that sent the browser here, and so the code in this address, is nobody else's business
    res.setHeader('Referrer-Policy', 'no-referrer')
    const fail = (returnTo: string, code: OAuthErrorCode) => back(res, returnTo, ERROR_PARAM, code)

    const key = typeof req.query.state === 'string'
      ? req.query.state
      : ''
    const flow = state.flows.get(key)
    state.flows.delete(key)
    const cookie = cookieOf(req)
    // Without the cookie of the browser that started it, this is someone else's login: a link sent to a player to
    // log them in to an account that isn't theirs
    if (!flow || flow.provider !== req.params.provider || flow.expiresAt <= Date.now() || !cookie || !same(sha256(cookie), flow.browser)) {
      fail('/', 'expired')
      return
    }

    const provider = state.providers.get(flow.provider)
    const code = typeof req.query.code === 'string'
      ? req.query.code
      : ''
    if (!provider || !code) {
      const error = typeof req.query.error === 'string'
        ? req.query.error
        : ''
      if (error !== 'access_denied') {
        log()?.warn(`OAuth: ${provider?.name ?? flow.provider} sent the browser back without a code${error
          ? `: ${error.slice(0, 200)}`
          : ''}`)
      }
      fail(flow.returnTo, error === 'access_denied'
        ? 'cancelled'
        : 'provider')
      return
    }

    void (async () => {
      const auth = accounts(state)
      const profile = await userFor(provider, flow, code)
      const session = await signIn(auth, provider, flow, profile)
      state.pending.set(flow.browser, { session, expiresAt: Date.now() + PENDING_MS })
      log()?.info(`OAuth: ${session.account.name} logged in with ${provider.name}`)
      back(res, flow.returnTo, DONE_PARAM, provider.id)
    })().catch((err: unknown) => {
      const status = statusOf(err)
      if (err instanceof ProviderError) {
        log()?.warn(`OAuth: ${err.message}`)
        fail(flow.returnTo, 'provider')
      }
      else if (status === 403) {
        fail(flow.returnTo, 'disabled')
      }
      else if (status === 409) {
        fail(flow.returnTo, 'linked')
      }
      else if (status === 503) {
        fail(flow.returnTo, 'unavailable')
      }
      else {
        log()?.error(`OAuth: logging in with ${provider.name} failed: ${describeError(err)}`)
        fail(flow.returnTo, 'failed')
      }
    })
  })
}

export default {
  name: 'OAuth',
  setup(ctx: ServerPluginContext) {
    const state = stateOf(ctx.server)
    state.ctx = ctx
    // So graphs with these nodes load on the server too. They only do something in the browser
    registerOAuthNodes(ctx, {})
    const { path } = ctx.options
    state.path = typeof path === 'string' && path.startsWith('/')
      ? path.replace(TRAILING_SLASHES_RE, '')
      : DEFAULT_PATH

    const { providers, problems } = parseProviders(ctx.options.providers)
    state.providers = providers
    for (const problem of problems)
      ctx.logger?.error(`OAuth: ${problem}`)

    if (!ctx.plugin?.(AUTH_PACKAGE))
      ctx.logger?.error('OAuth: no auth plugin, so nobody can log in through a provider. Install @mavonengine/auth')
    if (providers.size === 0) {
      ctx.logger?.warn('OAuth: no provider is set up, see "providers" in the plugin\'s options')
      return
    }

    const production = process.env.NODE_ENV === 'production'
    if (!ctx.appUrl && production)
      ctx.logger?.error(`OAuth: set "appUrl" in mavonengine.json (or ${APP_URL_ENV}): until then nobody can log in through a provider`)
    for (const provider of providers.values()) {
      ctx.logger?.info(`OAuth: players can log in with ${provider.name}${ctx.appUrl
        ? `. Its redirect URI is ${ctx.appUrl}${state.path}/${provider.id}/callback`
        : ''}`)
    }
  },
  http(app: Express, ctx: ServerPluginContext) {
    mountOAuthApi(app, stateOf(ctx.server))
  },
  destroy(ctx: ServerPluginContext) {
    const state = stateOf(ctx.server)
    state.ctx = undefined
    state.providers = new Map()
    state.flows.clear()
    state.pending.clear()
    state.starts.clear()
  },
} satisfies ServerPlugin
