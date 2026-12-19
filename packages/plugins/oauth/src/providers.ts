import process from 'node:process'
import { PROVIDER_ID_RE } from './protocol'

/** Where in a provider's answer about the user a value is: the first of these keys that has one */
export type Field = string | string[]

/**
 * A provider as the options give it, under `providers.<id>`. `google` and `facebook` only need a `clientId`; any
 * other id needs the three URLs too. The client secret is never an option: it comes from the environment, see
 * `secretEnv()`
 */
export interface ProviderOptions {
  /** Name to show on the button. Default the preset's, else the id */
  name?: string
  /** The OAuth client id the provider gave the game. Default `MAVONENGINE_OAUTH_<ID>_CLIENT_ID` */
  clientId?: string
  /** The provider's login page */
  authorizeUrl?: string
  /** Where a code is exchanged for an access token, by a form POST */
  tokenUrl?: string
  /** Where the access token, sent as `Authorization: Bearer`, gets the user as JSON */
  userUrl?: string
  scopes?: string[]
  /** More query parameters for the login page, e.g. `{ "prompt": "select_account" }` */
  params?: Record<string, string>
  /** Where the user's id, name and email are in what `userUrl` answers */
  fields?: {
    id?: Field
    name?: Field
    email?: Field
    /** Whether the provider checked the email is the user's. Without it, emails count as unchecked */
    emailVerified?: Field
  }
}

/** A provider that can be logged in through: everything is there */
export interface Provider {
  id: string
  name: string
  clientId: string
  clientSecret: string
  authorizeUrl: string
  tokenUrl: string
  userUrl: string
  scopes: string[]
  params: Record<string, string>
  fields: { id: string[], name: string[], email: string[], emailVerified: string[] }
}

type Preset = Required<Pick<ProviderOptions, 'name' | 'authorizeUrl' | 'tokenUrl' | 'userUrl' | 'scopes' | 'fields'>>

export const PRESETS: Record<string, Preset> = {
  google: {
    name: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scopes: ['openid', 'email', 'profile'],
    fields: {
      id: 'sub',
      name: 'name',
      email: 'email',
      emailVerified: 'email_verified',
    },
  },
  facebook: {
    name: 'Facebook',
    // Without a version in the path Facebook uses the oldest one the app still has, so these don't run out
    authorizeUrl: 'https://www.facebook.com/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/oauth/access_token',
    userUrl: 'https://graph.facebook.com/me?fields=id,name,email',
    scopes: ['public_profile', 'email'],
    // Facebook doesn't say whether the email was confirmed, and gives none for accounts made with a phone number
    fields: { id: 'id', name: 'name', email: 'email' },
  },
}

const NOT_ENV_RE = /[^A-Z0-9]/g
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function envKey(id: string, what: string): string {
  return `MAVONENGINE_OAUTH_${id.toUpperCase().replace(NOT_ENV_RE, '_')}_${what}`
}

/** The environment variable a provider's client secret is read from: `MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET` */
export function secretEnv(id: string): string {
  return envKey(id, 'CLIENT_SECRET')
}

/** The environment variable that gives a provider's client id when the options have none */
export function clientIdEnv(id: string): string {
  return envKey(id, 'CLIENT_ID')
}

/** An https URL, or http to this machine for a provider in development. Undefined for anything else */
function endpoint(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
      ? value
      : undefined
  }
  catch {
    return undefined
  }
}

function keys(field: unknown, fallback: Field | undefined): string[] {
  const list = (Array.isArray(field)
    ? field
    : [field]).filter((key): key is string => typeof key === 'string' && key !== '')
  if (list.length > 0)
    return list
  return fallback === undefined
    ? []
    : [fallback].flat()
}

function strings(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string')
        out[key] = entry
    }
  }
  return out
}

/** Query parameters of the login page the plugin sets itself: `params` can't replace them */
const OWN_PARAMS = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
])

/**
 * The providers of the options that can be logged in through, and what is wrong with the others, to log.
 * A provider needs a client id and its secret in the environment, and the three URLs unless it is a preset
 */
export function parseProviders(raw: unknown, env: NodeJS.ProcessEnv = process.env): { providers: Map<string, Provider>, problems: string[] } {
  const providers = new Map<string, Provider>()
  const problems: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { providers, problems }

  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === false)
      continue
    if (!PROVIDER_ID_RE.test(id) || id === 'password') {
      problems.push(`"${id}" can't be a provider's id: use lowercase letters, digits, "_" and "-", starting with a letter`)
      continue
    }

    const options = (value && typeof value === 'object'
      ? value
      : {}) as Record<string, unknown>
    const preset: Partial<Preset> = PRESETS[id] ?? {}
    const name = typeof options.name === 'string' && options.name
      ? options.name
      : preset.name ?? id
    // It would be in the game's client bundle, where every player can read it
    if ('clientSecret' in options) {
      problems.push(`${name}: "clientSecret" must not be in mavonengine.json, whose plugin options are built into the game's client. Take it out, get a new secret from the provider if the game was ever built with it, and set ${secretEnv(id)} instead`)
      continue
    }

    const clientId = typeof options.clientId === 'string' && options.clientId
      ? options.clientId
      : env[clientIdEnv(id)]
    const clientSecret = env[secretEnv(id)]
    const authorizeUrl = endpoint(options.authorizeUrl ?? preset.authorizeUrl)
    const tokenUrl = endpoint(options.tokenUrl ?? preset.tokenUrl)
    const userUrl = endpoint(options.userUrl ?? preset.userUrl)
    const missing = [
      !clientId && `"clientId" (or ${clientIdEnv(id)})`,
      !clientSecret && `its client secret in ${secretEnv(id)}`,
      !authorizeUrl && 'an https "authorizeUrl"',
      !tokenUrl && 'an https "tokenUrl"',
      !userUrl && 'an https "userUrl"',
    ].filter(Boolean)
    if (missing.length > 0) {
      problems.push(`${name} is off, it needs ${missing.join(', ')}`)
      continue
    }

    const fields = (options.fields && typeof options.fields === 'object'
      ? options.fields
      : {}) as Record<string, unknown>
    providers.set(id, {
      id,
      name,
      clientId: clientId!,
      clientSecret: clientSecret!,
      authorizeUrl: authorizeUrl!,
      tokenUrl: tokenUrl!,
      userUrl: userUrl!,
      scopes: Array.isArray(options.scopes) && options.scopes.every(scope => typeof scope === 'string')
        ? options.scopes as string[]
        : preset.scopes ?? [],
      params: Object.fromEntries(Object.entries(strings(options.params)).filter(([key]) => !OWN_PARAMS.has(key))),
      fields: {
        id: keys(fields.id, preset.fields?.id ?? ['sub', 'id']),
        name: keys(fields.name, preset.fields?.name ?? ['name', 'username', 'login']),
        email: keys(fields.email, preset.fields?.email ?? 'email'),
        emailVerified: keys(fields.emailVerified, preset.fields ? preset.fields.emailVerified : 'email_verified'),
      },
    })
  }

  return { providers, problems }
}

/** Who the provider says the user is */
export interface Profile {
  id: string
  name?: string
  email?: string
  emailVerified: boolean
}

function first(user: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    const value = user[name]
    if (value !== undefined && value !== null && value !== '')
      return value
  }
  return undefined
}

/** The user in what a provider's `userUrl` answered. Undefined when it names no id, which nothing can be linked to */
export function profileFrom(provider: Provider, user: unknown): Profile | undefined {
  if (!user || typeof user !== 'object' || Array.isArray(user))
    return undefined
  const data = user as Record<string, unknown>
  const id = first(data, provider.fields.id)
  if (typeof id !== 'string' && typeof id !== 'number')
    return undefined

  const name = first(data, provider.fields.name)
  const email = first(data, provider.fields.email)
  const verified = first(data, provider.fields.emailVerified)
  return {
    id: String(id),
    name: typeof name === 'string'
      ? name
      : undefined,
    email: typeof email === 'string'
      ? email
      : undefined,
    emailVerified: typeof email === 'string' && (verified === true || verified === 'true'),
  }
}
