import type { AccountInfo, SessionResponse } from '@mavonengine/auth/client'
import type { ClientPlugin, ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { OAuthErrorCode, ProviderInfo, StartResponse } from './protocol'
import { adoptSession, sessionToken } from '@mavonengine/auth/client'
import { FAILED_EVENT, failureValues, registerOAuthNodes } from './nodes'
import { DEFAULT_PATH, DONE_PARAM, ERROR_MESSAGES, ERROR_PARAM, isErrorCode } from './protocol'

export type { OAuthErrorCode, ProviderInfo } from './protocol'

const TRAILING_SLASHES_RE = /\/+$/

/** A login through a provider that didn't work. `code` says why, `message` in words to show the player */
export class OAuthError extends Error {
  constructor(readonly code: OAuthErrorCode, message: string = ERROR_MESSAGES[code], readonly status?: number) {
    super(message)
    this.name = 'OAuthError'
  }
}

export interface LoginOptions {
  /** Path of the page to come back to after the login. Default the page the player is on */
  returnTo?: string
  /**
   * Add the provider to the account that is logged in, as another way to log in to it, instead of logging in to the
   * provider's own account. A guest's account is always kept that way, with or without this
   */
  link?: boolean
}

let basePath = DEFAULT_PATH

async function call<T>(method: string, path: string, body?: object, notFound: OAuthErrorCode = 'failed'): Promise<T> {
  const headers: Record<string, string> = {}
  if (body)
    headers['Content-Type'] = 'application/json'
  const token = sessionToken()
  if (token)
    headers.Authorization = `Bearer ${token}`

  let res: Response
  try {
    res = await fetch(`${basePath}${path}`, {
      method,
      headers,
      // The server knows the browser that started a login by a cookie
      credentials: 'same-origin',
      body: body
        ? JSON.stringify(body)
        : undefined,
    })
  }
  catch {
    throw new OAuthError('unavailable', 'The game server can\'t be reached')
  }
  const json = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) {
    throw new OAuthError(res.status === 503 || res.status === 429
      ? 'unavailable'
      : res.status === 404
        ? notFound
        : 'failed', json.error ?? `${res.status} ${res.statusText}`, res.status)
  }
  return json
}

/** The logins the server takes, to make buttons of: `[{ id: 'google', name: 'Google' }]` */
export async function providers(): Promise<ProviderInfo[]> {
  return (await call<{ providers: ProviderInfo[] }>('GET', '/providers')).providers
}

/**
 * Start a login and resolve with the provider's login page, for a game that opens it itself. `loginWith()` does both.
 * Rejects with an `OAuthError`
 */
export async function loginUrl(provider: string, options: LoginOptions = {}): Promise<string> {
  const returnTo = options.returnTo ?? `${location.pathname}${location.search}`
  const { url } = await call<StartResponse>('POST', `/${encodeURIComponent(provider)}/start`, options.link
    ? { returnTo, link: true }
    : { returnTo })
  return url
}

/**
 * Log in through a provider, e.g. `loginWith('google')` from the click on a button: the browser leaves for the
 * provider's login page and comes back to this page, where `completeLogin()` finishes it. A guest keeps its account.
 * Rejects with an `OAuthError` when the login can't be started
 */
export async function loginWith(provider: string, options: LoginOptions = {}): Promise<void> {
  location.assign(await loginUrl(provider, options))
}

/** Add a provider to the logged in account as another way to log in to it. Otherwise like `loginWith()` */
export function linkWith(provider: string, options: Omit<LoginOptions, 'link'> = {}): Promise<void> {
  return loginWith(provider, { ...options, link: true })
}

/** Take the plugin's parameters out of the address, so a reload or a shared link doesn't carry them */
function tidyAddress() {
  const url = new URL(location.href)
  url.searchParams.delete(DONE_PARAM)
  url.searchParams.delete(ERROR_PARAM)
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

/** The login the browser came back from, being finished: handed to the first `completeLogin()` that asks */
let completing: Promise<AccountInfo> | undefined
/** The last login that didn't work, for the Login Error node */
let failure: OAuthError | undefined
/** Fires On Login Failed in the logic graphs, once the plugin is set up on a core that has events for plugins */
let tellGraphs: ((error: OAuthError) => void) | undefined

function failed(err: unknown): OAuthError {
  failure = err instanceof OAuthError
    ? err
    : new OAuthError('failed', (err as Error)?.message || undefined)
  return failure
}

/** Finish the login the address says the browser is back from, if it hasn't been taken up already */
function begin() {
  const query = new URLSearchParams(location.search)
  const error = query.get(ERROR_PARAM)
  if (error === null && !query.has(DONE_PARAM))
    return

  tidyAddress()
  failure = undefined
  completing = error !== null
    ? Promise.reject(failed(new OAuthError(isErrorCode(error)
        ? error
        : 'failed')))
    : call<SessionResponse>('POST', '/complete', undefined, 'expired').then(adoptSession, (err: unknown) => {
        throw failed(err)
      })
  // Whoever calls completeLogin() hears of it. Without anyone, it is no unhandled rejection: the Login Error node has it
  completing.catch(() => {})
}

/**
 * Finish a login the browser just came back from: call it when the page starts, before `checkSession()`. Resolves
 * with the account once logged in, like `login()`, and with undefined when the page wasn't opened by a login, or
 * `completeLogin()` already told of it. Rejects with an `OAuthError` when the login didn't work, e.g. `cancelled`
 * when the player backed out.
 *
 * The plugin starts finishing the login as soon as it is set up, so a game made of logic graphs needs no call:
 * its graphs read Get Account and Login Error. This resolves with that same login
 */
export function completeLogin(): Promise<AccountInfo | undefined> {
  begin()
  const login = completing
  completing = undefined
  return login ?? Promise.resolve(undefined)
}

export default {
  name: 'OAuth',
  setup(ctx: ClientPluginContext) {
    const path = ctx.options.path
    basePath = typeof path === 'string' && path.startsWith('/')
      ? path.replace(TRAILING_SLASHES_RE, '')
      : DEFAULT_PATH

    // Cores before 0.0.32 have no events for plugins
    tellGraphs = typeof ctx.triggerGraphEvent === 'function'
      ? error => ctx.triggerGraphEvent(FAILED_EVENT, failureValues(error))
      : undefined
    registerOAuthNodes(ctx, {
      loginWith: (provider, link) => {
        failure = undefined
        loginWith(provider, { link }).catch((err: unknown) => tellGraphs?.(failed(err)))
      },
      failure: () => failure,
    })
    if (typeof window !== 'undefined')
      begin()
  },
} satisfies ClientPlugin
