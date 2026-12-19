import type { Buffer } from 'node:buffer'
import Stripe from 'stripe'

/*
 * Stripe's SDK as the plugin sets it up, and the little around it that the SDK doesn't bring.
 */

export { Stripe }

/** How long Stripe gets to answer */
const TIMEOUT_MS = 15_000

export interface StripeClientOptions {
  secretKey: string
  /** Another address for Stripe's API, e.g. a stand-in on localhost in tests. Default Stripe's */
  apiUrl?: string
  /** The API version to ask with. Default the one the SDK was made for */
  apiVersion?: string
}

export function createStripeClient(options: StripeClientOptions): Stripe {
  const url = options.apiUrl
    ? new URL(options.apiUrl)
    : undefined
  return new Stripe(options.secretKey, {
    timeout: TIMEOUT_MS,
    // Once more for a connection that dropped or a 5xx: the SDK sends an idempotency key, so nothing is made twice
    maxNetworkRetries: 1,
    ...(options.apiVersion && { apiVersion: options.apiVersion as Stripe.StripeConfig['apiVersion'] }),
    ...(url && {
      host: url.hostname,
      port: url.port || (url.protocol === 'https:'
        ? 443
        : 80),
      protocol: url.protocol === 'https:'
        ? 'https'
        : 'http',
    }),
  })
}

/** Whether `err` is Stripe turning a request down, or not being reached */
export function isStripeError(err: unknown): err is InstanceType<typeof Stripe.errors.StripeError> {
  return err instanceof Stripe.errors.StripeError
}

/**
 * The `Stripe-Signature` header Stripe would send `payload` with, for tests of a game's webhook handling:
 * `fetch(url, { method: 'POST', body, headers: { 'Stripe-Signature': signWebhook(body, secret) } })`
 */
export function signWebhook(payload: string | Buffer, secret: string, timestamp: number = Math.floor(Date.now() / 1000)): string {
  return Stripe.webhooks.generateTestHeaderString({
    payload: payload.toString(),
    secret,
    timestamp,
  })
}

/**
 * A subscription as far as the plugin reads it, loosely: webhooks bring it in the API version of the endpoint, which
 * may be older than the SDK's types
 */
export interface LooseSubscription {
  id: string
  customer: string | { id: string }
  status: string
  cancel_at_period_end?: boolean
  /** Unix seconds it is set to end at, e.g. cancelled in the customer portal */
  cancel_at?: number | null
  /** Unix seconds. On the subscription until API version 2025-03-31, on its items since */
  current_period_end?: number | null
  items?: { data?: { price?: { id?: string, product?: unknown }, current_period_end?: number | null }[] }
  metadata?: Record<string, string> | null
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

/**
 * Currencies that have no smaller unit, but which Stripe's API still takes as if they had hundredths: 5 ISK is the
 * amount 500, and the last two digits are always 00. See the special cases of https://docs.stripe.com/currencies
 */
const WHOLE_AS_HUNDREDTHS: ReadonlySet<string> = new Set(['isk', 'ugx'])

/** Whether amounts in a currency have to be whole units of it, though Stripe counts them in hundredths: ISK and UGX */
export function wholeUnitsOnly(currency: string): boolean {
  return WHOLE_AS_HUNDREDTHS.has(currency.toLowerCase())
}

/**
 * How many digits Stripe's amounts in a currency have after the point: 2 for usd, 0 for jpy. As the currency is
 * written everywhere, but for ISK and UGX, which Stripe counts in hundredths
 */
export function currencyDigits(currency: string): number {
  if (wholeUnitsOnly(currency))
    return 2
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  }
  catch {
    return 2
  }
}

/** An amount in a currency's smallest unit, in words: `formatAmount(499, 'usd')` → `$4.99` */
export function formatAmount(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).format(amount / 10 ** currencyDigits(currency))
  }
  catch {
    return `${amount} ${currency}`
  }
}
