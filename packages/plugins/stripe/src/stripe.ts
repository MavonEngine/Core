import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

/*
 * The little of Stripe's API the plugin uses, over fetch: form encoded requests with the secret key, and the check
 * of a webhook's signature. No SDK, so the plugin brings no dependency and works with whatever API version the
 * Stripe account is on.
 */

export const STRIPE_API_URL = 'https://api.stripe.com'

/** How long Stripe gets to answer */
const TIMEOUT_MS = 15_000

/** How far a webhook's time may be from this server's, in seconds: Stripe's own default */
export const WEBHOOK_TOLERANCE_SECONDS = 300

/** Stripe turned a request down, or couldn't be reached. `code` and `param` are Stripe's, e.g. `resource_missing` */
export class StripeApiError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string, readonly param?: string) {
    super(message)
    this.name = 'StripeApiError'
  }
}

export type ParamValue = string | number | boolean | undefined | ParamValue[] | { [key: string]: ParamValue }
export type Params = Record<string, ParamValue>

/** The way Stripe takes nested values in a form: `line_items[0][price]=price_1&metadata[account]=a1` */
export function encodeForm(params: Params): string {
  const form = new URLSearchParams()
  const add = (key: string, value: ParamValue) => {
    if (value === undefined)
      return
    if (Array.isArray(value))
      value.forEach((item, index) => add(`${key}[${index}]`, item))
    else if (typeof value === 'object')
      Object.entries(value).forEach(([name, item]) => add(`${key}[${name}]`, item))
    else
      form.append(key, String(value))
  }
  for (const [key, value] of Object.entries(params))
    add(key, value)
  return form.toString()
}

export interface StripeClientOptions {
  secretKey: string
  /** Default `https://api.stripe.com` */
  apiUrl?: string
  /** Sent as `Stripe-Version`. Without, the account's default version answers */
  apiVersion?: string
}

export interface StripeClient {
  get<T = Record<string, unknown>>(path: string, params?: Params): Promise<T>
  post<T = Record<string, unknown>>(path: string, params?: Params): Promise<T>
  delete<T = Record<string, unknown>>(path: string, params?: Params): Promise<T>
}

export function createStripeClient(options: StripeClientOptions): StripeClient {
  const base = options.apiUrl ?? STRIPE_API_URL

  async function request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params = {}): Promise<T> {
    const form = encodeForm(params)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.secretKey}`,
      Accept: 'application/json',
    }
    if (options.apiVersion)
      headers['Stripe-Version'] = options.apiVersion
    if (method === 'POST')
      headers['Content-Type'] = 'application/x-www-form-urlencoded'

    let res: Response
    try {
      res = await fetch(`${base}${path}${method !== 'POST' && form
        ? `?${form}`
        : ''}`, {
        method,
        headers,
        body: method === 'POST'
          ? form
          : undefined,
        // A redirect would send the secret key on to wherever it points
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    }
    catch (err) {
      throw new StripeApiError(`Stripe could not be reached for ${method} ${path}: ${(err as Error)?.message ?? err}`)
    }

    const json: unknown = await res.json().catch(() => undefined)
    if (!res.ok || !json || typeof json !== 'object' || Array.isArray(json)) {
      const error = ((json as { error?: unknown } | undefined)?.error ?? {}) as { message?: unknown, code?: unknown, param?: unknown }
      const text = (value: unknown) => typeof value === 'string'
        ? value
        : undefined
      throw new StripeApiError(`Stripe answered ${res.status} for ${method} ${path}${text(error.message)
        ? `: ${text(error.message)}`
        : ''}`.slice(0, 500), res.status, text(error.code), text(error.param))
    }
    return json as T
  }

  return {
    get: (path, params) => request('GET', path, params),
    post: (path, params) => request('POST', path, params),
    delete: (path, params) => request('DELETE', path, params),
  }
}

/** A webhook that isn't Stripe's, or is too old to take */
export class WebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebhookError'
  }
}

/** An event as a webhook brings it */
export interface StripeEvent {
  id: string
  type: string
  data: { object: Record<string, unknown> }
  livemode?: boolean
}

function signature(payload: string | Buffer, secret: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest('hex')
}

/**
 * The `Stripe-Signature` header Stripe would send `payload` with, for tests of a game's webhook handling:
 * `fetch(url, { method: 'POST', body, headers: { 'Stripe-Signature': signWebhook(body, secret) } })`
 */
export function signWebhook(payload: string | Buffer, secret: string, timestamp: number = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${signature(payload, secret, timestamp)}`
}

/**
 * The event of a webhook, once its signature says it is Stripe's: an HMAC of the time and the body exactly as it
 * was sent, with the endpoint's signing secret. Throws a `WebhookError` for anything else, and for one that is older
 * than `tolerance` seconds, which keeps a recorded webhook from being sent again later
 */
export function verifyWebhook(payload: Buffer, header: string | undefined, secret: string, tolerance: number = WEBHOOK_TOLERANCE_SECONDS, now: number = Date.now()): StripeEvent {
  let timestamp = Number.NaN
  const signatures: string[] = []
  for (const part of (header ?? '').split(',')) {
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (name === 't')
      timestamp = Number(value)
    else if (name === 'v1')
      signatures.push(value)
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0)
    throw new WebhookError('The webhook has no Stripe-Signature to check')

  const expected = Buffer.from(signature(payload, secret, timestamp))
  // More than one while a secret is being rolled: any of them will do
  const signed = signatures.some((candidate) => {
    const given = Buffer.from(candidate)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
  if (!signed)
    throw new WebhookError('The webhook\'s signature is wrong: it isn\'t Stripe\'s, or the signing secret is another endpoint\'s')
  if (Math.abs(now / 1000 - timestamp) > tolerance)
    throw new WebhookError('The webhook is too old')

  let event: unknown
  try {
    event = JSON.parse(payload.toString('utf8'))
  }
  catch {
    throw new WebhookError('The webhook is no JSON')
  }
  const { id, type, data } = (event ?? {}) as Partial<StripeEvent>
  if (typeof id !== 'string' || typeof type !== 'string' || !data || typeof data.object !== 'object' || !data.object)
    throw new WebhookError('The webhook is no event')
  return event as StripeEvent
}

/** A subscription as Stripe answers with it, as far as the plugin reads it */
export interface StripeSubscription {
  id: string
  customer: string | { id: string }
  status: string
  cancel_at_period_end?: boolean
  /** Unix seconds it is set to end at, e.g. cancelled in the customer portal */
  cancel_at?: number | null
  /** Unix seconds. On the subscription until API version 2025-03-31, on its items since */
  current_period_end?: number | null
  items?: { data?: { price?: { id?: string }, current_period_end?: number | null }[] }
  metadata?: Record<string, string> | null
}

/** A recurring price */
export interface StripePrice {
  id: string
  unit_amount?: number | null
  currency?: string
  recurring?: { interval?: string, interval_count?: number } | null
}

/** The id of what Stripe gives as an id or, expanded, as the object */
export function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value)
    return value
  const id = (value as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id
    ? id
    : undefined
}
