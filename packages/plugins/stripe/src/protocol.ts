/**
 * What the browser and the game server share of the subscriptions. No Node or DOM imports: both sides load it.
 */

/** Where the plugin's routes are unless `path` says otherwise */
export const DEFAULT_PATH = '/api/stripe'

/** Query parameter the page comes back with from Stripe, with a `ReturnResult`: `?stripe=success` */
export const RESULT_PARAM = 'stripe'

/** Query parameter with the id of the Checkout the page comes back from, next to `?stripe=success` */
export const SESSION_PARAM = 'stripe_session'

/** Sent to a player's game with its subscriptions, when it connects and whenever they change: a `SubscriptionsMessage` */
export const SUBSCRIPTIONS_MESSAGE = 'stripe:subscriptions'

/** The game event the client plugin triggers whenever what is known of the player's subscriptions changed: `game.on(SUBSCRIPTIONS_CHANGE_EVENT, (subscriptions: SubscriptionInfo[]) => …)` */
export const SUBSCRIPTIONS_CHANGE_EVENT = 'stripe:change'

/** Sent to a player's game with what it bought, when it connects and whenever that changes: an `OrdersMessage` */
export const ORDERS_MESSAGE = 'stripe:orders'

/** The game event the client plugin triggers whenever what is known of the player's orders changed: `game.on(ORDERS_CHANGE_EVENT, (orders: OrderInfo[]) => …)` */
export const ORDERS_CHANGE_EVENT = 'stripe:orders'

/** A plan's or a product's id, as in the options and the requests: `pro`, `supporter-yearly`, `gems-500` */
export const PLAN_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/

/** How the page came back from Stripe: from a Checkout that was paid or left, or from the customer portal */
export const RETURN_RESULTS = ['success', 'cancelled', 'portal'] as const

export type ReturnResult = typeof RETURN_RESULTS[number]

export function isReturnResult(value: unknown): value is ReturnResult {
  return RETURN_RESULTS.includes(value as ReturnResult)
}

/** What Stripe calls the state of a subscription */
export type SubscriptionStatus = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid' | 'paused'

/** A subscription of an account, as its game is told */
export interface SubscriptionInfo {
  /** Stripe's id of it, `sub_…` */
  id: string
  /** The plan of the options it is for, null for a price none of them has */
  plan: string | null
  status: SubscriptionStatus
  /** Whether it gives the player what the plan is for right now: paid up or in its trial */
  active: boolean
  /** It ends when the period that is paid for does, instead of renewing */
  cancelAtPeriodEnd: boolean
  /** ISO time the period that is paid for ends: when it renews, or ends when cancelled. Null when Stripe says none */
  currentPeriodEnd: string | null
}

/** What happened to a subscription */
export const SUBSCRIPTION_EVENTS = ['started', 'ended', 'updated'] as const

export type SubscriptionEvent = typeof SUBSCRIPTION_EVENTS[number]

export interface SubscriptionsMessage {
  subscriptions: SubscriptionInfo[]
  /** What changed, when something did: absent on the list sent when the game connects */
  event?: { type: SubscriptionEvent, id: string, plan: string | null }
}

/** A plan players can subscribe to, to make a button of */
export interface PlanInfo {
  id: string
  /** Name to show, e.g. `Pro` */
  name: string
  /** What a period costs, in the currency's smallest unit: 499 for $4.99. Absent when Stripe couldn't be asked */
  amount?: number
  /** Lower case ISO code, e.g. `usd` */
  currency?: string
  /** A period is `intervalCount` of these: `month` and 1 for monthly, `month` and 3 for quarterly */
  interval?: 'day' | 'week' | 'month' | 'year'
  intervalCount?: number
  /** Days a new subscription is free for */
  trialDays?: number
}

/** Something players buy once, to make a button of */
export interface ProductInfo {
  id: string
  /** Name to show, e.g. `500 gems` */
  name: string
  /** What one costs, in the currency's smallest unit: 499 for $4.99. Absent when Stripe couldn't be asked */
  amount?: number
  /** Lower case ISO code, e.g. `usd` */
  currency?: string
  /** An account buys it once, like an unlock, not again and again, like gems */
  once?: boolean
}

export interface ProductsResponse {
  products: ProductInfo[]
}

/** Something an account bought */
export interface OrderInfo {
  /** Stripe's id of the Checkout it was paid at, `cs_…` */
  id: string
  /** The product of the game it is of, null for one the game doesn't know */
  product: string | null
  quantity: number
  /** What was paid in all, in the currency's smallest unit */
  amount: number
  currency: string
  /** `refunded` once all of it was paid back */
  status: 'paid' | 'refunded'
  /** ISO time it was paid */
  createdAt: string
}

export interface OrdersResponse {
  orders: OrderInfo[]
}

/** What happened to an order */
export const ORDER_EVENTS = ['purchased', 'refunded'] as const

export type OrderEvent = typeof ORDER_EVENTS[number]

export interface OrdersMessage {
  orders: OrderInfo[]
  /** What changed, when something did: absent on the list sent when the game connects */
  event?: { type: OrderEvent, id: string, product: string | null, quantity: number }
}

/** What `POST <path>/checkout/complete` answers with */
export interface CompleteResponse extends SubscriptionsResponse, OrdersResponse {
  /** The order the Checkout was for, when it was a purchase that is paid */
  order?: OrderInfo
}

/** How often `product` was bought and not paid back, counting quantities */
export function boughtCount(orders: readonly OrderInfo[], product: string): number {
  return orders.reduce((sum, order) => order.status === 'paid' && order.product === product
    ? sum + order.quantity
    : sum, 0)
}

export interface PlansResponse {
  plans: PlanInfo[]
}

export interface SubscriptionsResponse {
  subscriptions: SubscriptionInfo[]
}

/** What the routes that start something at Stripe answer with */
export interface UrlResponse {
  /** Stripe's page: send the browser there */
  url: string
}

/** Why a request was turned down, in English. The server answers with these in the game's language where it has one */
export const ERROR_MESSAGES = {
  notLoggedIn: 'Log in to subscribe',
  guest: 'Register to subscribe: a guest account can\'t',
  accountDisabled: 'This account is disabled',
  unknownPlan: 'There is no such plan',
  unknownProduct: 'There is nothing like that to buy',
  alreadyBought: 'You have this already',
  alreadySubscribed: 'You are subscribed already',
  notSubscribed: 'You have no subscription',
  noCustomer: 'There is nothing to manage yet. Subscribe first',
  noCheckout: 'That checkout isn\'t yours, or it no longer exists',
  tooMany: 'Too many tries, wait a minute',
  invalid: 'That request can\'t be read',
  unavailable: 'Subscriptions are unavailable right now',
  stripe: 'The payment service didn\'t answer as expected. Try again',
  failed: 'Something went wrong. Try again',
} as const

export type StripeErrorCode = keyof typeof ERROR_MESSAGES

export function isErrorCode(value: unknown): value is StripeErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_MESSAGES, value)
}

/** What a route answers a request it turned down with */
export interface ErrorResponse {
  /** In words, for the player */
  error: string
  code: StripeErrorCode
}

/** The subscription that counts for `plan`, or for any plan without one: the first that is active */
export function activeSubscription(subscriptions: readonly SubscriptionInfo[], plan?: string): SubscriptionInfo | undefined {
  return subscriptions.find(subscription => subscription.active && (!plan || subscription.plan === plan))
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\\\u0000-\u001F\u007F]/

/**
 * Where Stripe sends the browser back to: a path on the game's own site, `/` for anything else. A full URL, or one a
 * browser would read as one (`//evil.example`, `/\evil.example`), would send players who paid to someone else's site
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000 || !value.startsWith('/') || value.startsWith('//') || UNSAFE_PATH_RE.test(value))
    return '/'
  // The fragment isn't sent on, and would hide the parameters the page is told the result with
  return value.split('#')[0]
}
