/**
 * What the browser and the game server share of the OAuth logins. No Node or DOM imports: both sides load it.
 */

/** Where the plugin's routes are unless `path` says otherwise */
export const DEFAULT_PATH = '/api/auth/oauth'

/** Query parameter the page comes back with after a login that worked, with the provider's id: `?oauth=google` */
export const DONE_PARAM = 'oauth'

/** Query parameter the page comes back with after a login that didn't, with an `OAuthErrorCode`: `?oauth_error=cancelled` */
export const ERROR_PARAM = 'oauth_error'

/** A provider's id, as in the options and the routes: `google`, `facebook`, `my-sso` */
export const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/

/** A provider the server takes logins through, to make a button of */
export interface ProviderInfo {
  id: string
  /** Name to show, e.g. `Google` */
  name: string
}

/** What `POST <path>/<provider>/start` answers with */
export interface StartResponse {
  /** The provider's login page: send the browser there */
  url: string
}

/** Why a login didn't work, as the page is told when the browser comes back */
export const ERROR_MESSAGES = {
  cancelled: 'The login was cancelled',
  expired: 'The login took too long, or was started in another browser. Try again',
  provider: 'The login service didn\'t answer as expected. Try again',
  disabled: 'This account is disabled',
  linked: 'That login already belongs to another account',
  unavailable: 'Logging in is unavailable right now',
  failed: 'Something went wrong. Try again',
} as const

export type OAuthErrorCode = keyof typeof ERROR_MESSAGES

export function isErrorCode(value: unknown): value is OAuthErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_MESSAGES, value)
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\\\u0000-\u001F\u007F]/

/**
 * Where to send the browser after the login: a path on the game's own site, `/` for anything else. A full URL, or
 * one a browser would read as one (`//evil.example`, `/\evil.example`), would make the login a way to send players
 * to someone else's site
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000 || !value.startsWith('/') || value.startsWith('//') || UNSAFE_PATH_RE.test(value))
    return '/'
  // The fragment isn't sent on, and would hide the parameters the page is told the result with
  return value.split('#')[0]
}
