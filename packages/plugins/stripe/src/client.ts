import type { ClientPlugin, ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { CompleteResponse, ErrorResponse, OrderInfo, OrdersMessage, OrdersResponse, PlanInfo, PlansResponse, ProductInfo, ProductsResponse, ReturnResult, StripeErrorCode, SubscriptionInfo, SubscriptionsMessage, SubscriptionsResponse, UrlResponse } from './protocol'
import { AUTH_EVENT, sessionToken } from '@mavonengine/auth/client'
import { FAILED_EVENT, failureValues, registerStripeNodes } from './nodes'
import { activeSubscription, boughtCount, DEFAULT_PATH, ERROR_MESSAGES, isErrorCode, isReturnResult, ORDER_EVENTS, ORDERS_CHANGE_EVENT, ORDERS_MESSAGE, RESULT_PARAM, SESSION_PARAM, SUBSCRIPTION_EVENTS, SUBSCRIPTIONS_CHANGE_EVENT, SUBSCRIPTIONS_MESSAGE } from './protocol'

export { stripeNodes } from './nodes'
export type { StripeNodeSide } from './nodes'
export * from './protocol'

const TRAILING_SLASHES_RE = /\/+$/

/** A request the server turned down. `code` says why, `message` in words to show the player */
export class StripeError extends Error {
  constructor(readonly code: StripeErrorCode, message: string = ERROR_MESSAGES[code], readonly status?: number) {
    super(message)
    this.name = 'StripeError'
  }
}

export interface ReturnOptions {
  /** Path of the page to come back to from Stripe. Default the page the player is on */
  returnTo?: string
}

/** How the page came back from Stripe, and what the player has now */
export interface CheckoutReturn {
  /** `success` from a Checkout that was paid, `cancelled` from one the player left, `portal` from the customer portal */
  result: ReturnResult
  subscriptions: SubscriptionInfo[]
  /** What the player bought, the newest first */
  orders: OrderInfo[]
  /** The order the Checkout was for, when it was a purchase that is paid */
  order?: OrderInfo
}

export interface BuyOptions extends ReturnOptions {
  /** How many, 1 to 99. Default 1 */
  quantity?: number
}

/** The parts of the game's connection used, which is what geckos.io's ClientChannel has */
interface Socket {
  on(event: string, callback: (data: unknown) => void): void
}

let basePath = DEFAULT_PATH
/** The language the game runs in, which the server answers in. Undefined on cores before 0.0.32 */
let gameLocale: () => string | undefined = () => undefined
/** What the player has, as far as the server said. Empty until it did */
let known: SubscriptionInfo[] = []
let loaded = false
/** What the player bought, as far as the server said */
let boughtOrders: OrderInfo[] = []
const orderListeners = new Set<(orders: readonly OrderInfo[]) => void>()
const listeners = new Set<(subscriptions: readonly SubscriptionInfo[]) => void>()
let socket: Socket | undefined
/** The game the plugin is set up in, whose listeners are told of changes: `game.on(SUBSCRIPTIONS_CHANGE_EVENT, …)` */
let game: { trigger?(name: string, event?: unknown): void } | undefined
/** Fires the plugin's events in the logic graphs, once the plugin is set up on a core that has events for plugins */
let tellGraphs: ((event: string, values: Record<string, string | number>) => void) | undefined

function keepOrders(orders: unknown): OrderInfo[] {
  boughtOrders = Array.isArray(orders)
    ? (orders as unknown[]).filter((entry): entry is OrderInfo => !!entry && typeof entry === 'object' && typeof (entry as OrderInfo).id === 'string')
    : []
  for (const listener of orderListeners) {
    try {
      listener(boughtOrders)
    }
    catch {
      // One listener's mistake isn't the others' to miss the change for
    }
  }
  game?.trigger?.(ORDERS_CHANGE_EVENT, boughtOrders)
  return boughtOrders
}

function keep(subscriptions: unknown): SubscriptionInfo[] {
  known = Array.isArray(subscriptions)
    ? (subscriptions as unknown[]).filter((entry): entry is SubscriptionInfo => !!entry && typeof entry === 'object' && typeof (entry as SubscriptionInfo).id === 'string')
    : []
  loaded = true
  for (const listener of listeners) {
    try {
      listener(known)
    }
    catch {
      // One listener's mistake isn't the others' to miss the change for
    }
  }
  game?.trigger?.(SUBSCRIPTIONS_CHANGE_EVENT, known)
  return known
}

async function call<T>(method: string, path: string, body?: object): Promise<T> {
  const headers: Record<string, string> = {}
  if (body)
    headers['Content-Type'] = 'application/json'
  const token = sessionToken()
  if (token)
    headers.Authorization = `Bearer ${token}`
  const locale = gameLocale()
  if (locale)
    headers['Accept-Language'] = locale

  let res: Response
  try {
    res = await fetch(`${basePath}${path}`, {
      method,
      headers,
      body: body
        ? JSON.stringify(body)
        : undefined,
    })
  }
  catch {
    throw new StripeError('unavailable', 'The game server can\'t be reached')
  }
  const json = await res.json().catch(() => ({})) as T & Partial<ErrorResponse>
  if (!res.ok) {
    const code = isErrorCode(json.code)
      ? json.code
      : res.status === 401
        ? 'notLoggedIn'
        : res.status === 503
          ? 'unavailable'
          : 'failed'
    throw new StripeError(code, typeof json.error === 'string'
      ? json.error
      : undefined, res.status)
  }
  return json
}

/** The plans the server has, to make buttons of: `[{ id: 'pro', name: 'Pro', amount: 499, currency: 'usd', interval: 'month' }]` */
export async function plans(): Promise<PlanInfo[]> {
  return (await call<PlansResponse>('GET', '/plans')).plans
}

/**
 * Ask the server what the player has, the newest first. Resolves with nothing when logged out. `current()` and
 * `isSubscribed()` answer from what this brought, without asking
 */
export async function subscriptions(): Promise<SubscriptionInfo[]> {
  return (await refresh()).subscriptions
}

/**
 * Ask the server for everything of the player at once: its subscriptions and what it bought. Resolves with nothing
 * of either when logged out
 */
export async function refresh(): Promise<{ subscriptions: SubscriptionInfo[], orders: OrderInfo[] }> {
  if (!sessionToken()) {
    return {
      subscriptions: keep([]),
      orders: keepOrders([]),
    }
  }
  const answer = await call<SubscriptionsResponse & OrdersResponse>('GET', '/me')
  return {
    subscriptions: keep(answer.subscriptions),
    orders: keepOrders(answer.orders),
  }
}

/** Ask the server what the player bought, the newest first. `currentOrders()` and `hasBought()` answer from what this brought */
export async function orders(): Promise<OrderInfo[]> {
  return (await refresh()).orders
}

/** What the player bought, as far as the server said so far */
export function currentOrders(): readonly OrderInfo[] {
  return boughtOrders
}

/** How often the player bought a product and wasn't paid back, counting quantities. From what the server said so far */
export function bought(product: string): number {
  return boughtCount(boughtOrders, product)
}

/** Whether the player bought a product, e.g. an unlock. From what the server said so far */
export function hasBought(product: string): boolean {
  return bought(product) > 0
}

/** Be told whenever what the player bought changed. Returns a function that stops it */
export function onOrders(listener: (orders: readonly OrderInfo[]) => void): () => void {
  orderListeners.add(listener)
  return () => void orderListeners.delete(listener)
}

/** What the server has to buy once, to make buttons of: `[{ id: 'gems-500', name: '500 gems', amount: 499, currency: 'usd' }]` */
export async function products(): Promise<ProductInfo[]> {
  return (await call<ProductsResponse>('GET', '/products')).products
}

/** What the player has, as far as the server said so far: after `subscriptions()`, or once the game connected */
export function current(): readonly SubscriptionInfo[] {
  return known
}

/** Whether the server said what the player has since the page loaded or the account changed */
export function isLoaded(): boolean {
  return loaded
}

/** Whether the player has an active subscription, to `plan` or to any. From what the server said so far */
export function isSubscribed(plan?: string): boolean {
  return !!activeSubscription(known, plan)
}

/** Be told whenever what the player has changed, e.g. to unlock what a plan brings. Returns a function that stops it */
export function onChange(listener: (subscriptions: readonly SubscriptionInfo[]) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

function here(): string {
  return `${location.pathname}${location.search}`
}

/**
 * Start subscribing and resolve with Stripe's Checkout page, for a game that opens it itself. `subscribe()` does both.
 * Rejects with a `StripeError`
 */
export async function checkoutUrl(plan?: string, options: ReturnOptions = {}): Promise<string> {
  const { url } = await call<UrlResponse>('POST', '/checkout', {
    ...(plan && { plan }),
    returnTo: options.returnTo ?? here(),
  })
  return url
}

/**
 * Subscribe to a plan, e.g. `subscribe('pro')` from the click on a button: the browser leaves for Stripe's Checkout
 * and comes back to this page, where `completeCheckout()` says how it went. Without a plan, the only one the server
 * has. Rejects with a `StripeError` when it can't be started, e.g. `alreadySubscribed`
 */
export async function subscribe(plan?: string, options: ReturnOptions = {}): Promise<void> {
  location.assign(await checkoutUrl(plan, options))
}

/**
 * Start buying a product and resolve with Stripe's Checkout page, for a game that opens it itself. `buy()` does both.
 * Rejects with a `StripeError`
 */
export async function buyUrl(product: string, options: BuyOptions = {}): Promise<string> {
  const { url } = await call<UrlResponse>('POST', '/buy', {
    product,
    ...(options.quantity !== undefined && { quantity: options.quantity }),
    returnTo: options.returnTo ?? here(),
  })
  return url
}

/**
 * Buy a product once, e.g. `buy('gems-500')` from the click on a button: the browser leaves for Stripe's Checkout
 * and comes back to this page, where `completeCheckout()` says how it went, with the `order`. Rejects with a
 * `StripeError` when it can't be started, e.g. `alreadyBought` for a product an account buys once
 */
export async function buy(product: string, options: BuyOptions = {}): Promise<void> {
  location.assign(await buyUrl(product, options))
}

/** Resolve with Stripe's customer portal for the player, for a game that opens it itself. `manage()` does both */
export async function portalUrl(options: ReturnOptions = {}): Promise<string> {
  const { url } = await call<UrlResponse>('POST', '/portal', { returnTo: options.returnTo ?? here() })
  return url
}

/**
 * Send the player to Stripe's customer portal, to change how they pay, see invoices or cancel. Rejects with a
 * `StripeError`, `noCustomer` for a player who never went to pay
 */
export async function manage(options: ReturnOptions = {}): Promise<void> {
  location.assign(await portalUrl(options))
}

/**
 * Cancel the player's subscription, to `plan` or all: it stays active until the period that is paid for runs out.
 * Resolves with what the player has after
 */
export async function cancel(plan?: string): Promise<SubscriptionInfo[]> {
  return keep((await call<SubscriptionsResponse>('POST', '/cancel', plan
    ? { plan }
    : {})).subscriptions)
}

/** Take back a cancellation that hasn't run out yet */
export async function resume(plan?: string): Promise<SubscriptionInfo[]> {
  return keep((await call<SubscriptionsResponse>('POST', '/resume', plan
    ? { plan }
    : {})).subscriptions)
}

/** Take the plugin's parameters out of the address, so a reload or a shared link doesn't carry them */
function tidyAddress() {
  const url = new URL(location.href)
  url.searchParams.delete(RESULT_PARAM)
  url.searchParams.delete(SESSION_PARAM)
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

/** The return from Stripe being looked into: handed to the first `completeCheckout()` that asks */
let completing: Promise<CheckoutReturn> | undefined

/** Look into the return from Stripe the address tells of, if that hasn't been taken up already */
function begin() {
  const query = new URLSearchParams(location.search)
  const result = query.get(RESULT_PARAM)
  if (!isReturnResult(result))
    return
  const session = query.get(SESSION_PARAM)
  tidyAddress()

  const asked: Promise<Omit<CheckoutReturn, 'result'>> = result === 'success' && session
    // The server asks Stripe for the Checkout, so the player has what they paid for before the webhook came
    ? call<CompleteResponse>('POST', '/checkout/complete', { session }).then(answer => ({
        subscriptions: keep(answer.subscriptions),
        orders: keepOrders(answer.orders),
        ...(answer.order && { order: answer.order }),
      }))
    : result === 'cancelled'
      ? Promise.resolve({ subscriptions: known, orders: boughtOrders })
      : refresh()
  completing = asked.then(all => ({ result, ...all }))
  // Whoever calls completeCheckout() hears of it. Without anyone, it is no unhandled rejection
  completing.catch(() => {})
}

/**
 * Say how the trip to Stripe the browser just came back from went: call it when the page starts. Resolves with
 * `{ result, subscriptions }`, and with undefined when the page wasn't opened by a return from Stripe, or
 * `completeCheckout()` already told of it. Rejects with a `StripeError` when the server couldn't be asked.
 *
 * The plugin starts looking into it as soon as it is set up, so a game made of logic graphs needs no call: its
 * graphs read Is Subscribed and get On Subscription Started
 */
export function completeCheckout(): Promise<CheckoutReturn | undefined> {
  begin()
  const returned = completing
  completing = undefined
  return returned ?? Promise.resolve(undefined)
}

function failed(err: unknown) {
  const error = err instanceof StripeError
    ? err
    : new StripeError('failed', (err as Error)?.message || undefined)
  tellGraphs?.(FAILED_EVENT, failureValues(error) as Record<string, string>)
}

let stopWatchingAccount: (() => void) | undefined

/** What one account has is nothing to show the next: forget it when the account changes, and ask for the new one's */
function watchAccount() {
  stopWatchingAccount?.()
  stopWatchingAccount = undefined
  if (typeof window === 'undefined')
    return
  let last = sessionToken()
  const listener = () => {
    const token = sessionToken()
    if (token === last)
      return
    last = token
    loaded = false
    keep([])
    keepOrders([])
    if (token)
      refresh().catch(() => {})
  }
  window.addEventListener(AUTH_EVENT, listener)
  stopWatchingAccount = () => window.removeEventListener(AUTH_EVENT, listener)
}

export default {
  name: 'Stripe',
  setup(ctx: ClientPluginContext) {
    const path = ctx.options.path
    basePath = typeof path === 'string' && path.startsWith('/')
      ? path.replace(TRAILING_SLASHES_RE, '')
      : DEFAULT_PATH
    gameLocale = () => {
      const locale = (ctx.game as { locale?: unknown } | undefined)?.locale
      return typeof locale === 'string'
        ? locale
        : undefined
    }
    known = []
    boughtOrders = []
    loaded = false
    socket = undefined
    game = ctx.game as typeof game

    // Cores before 0.0.32 have no events for plugins
    tellGraphs = typeof ctx.triggerGraphEvent === 'function'
      ? (event, values) => ctx.triggerGraphEvent(event, values)
      : undefined
    registerStripeNodes(ctx, {
      subscribe: plan => void subscribe(plan || undefined).catch(failed),
      manage: () => void manage().catch(failed),
      // In the browser the player is always the one playing
      subscriptions: () => known,
      buy: (product, quantity) => void buy(product, { quantity }).catch(failed),
      orders: () => boughtOrders,
    })

    if (typeof window === 'undefined')
      return
    watchAccount()
    begin()
    // Known before the game connects, e.g. on a page that sells the plan. A return from Stripe asks by itself
    if (!completing && sessionToken())
      refresh().catch(() => {})
  },

  /** The game connects whenever it wants to, so the connection is looked for until it is there */
  update(_delta: number, ctx: ClientPluginContext) {
    const found = (ctx.game as unknown as { network?: { socket?: Socket } }).network?.socket
    if (!found || found === socket)
      return
    socket = found
    found.on(SUBSCRIPTIONS_MESSAGE, (data) => {
      const message = data as SubscriptionsMessage | null
      if (!message || !Array.isArray(message.subscriptions))
        return
      keep(message.subscriptions)
      const event = message.event
      if (event && SUBSCRIPTION_EVENTS.includes(event.type)) {
        const subscription = known.find(entry => entry.id === event.id)
        tellGraphs?.(event.type, { player: '', plan: event.plan ?? '', status: subscription?.status ?? '' })
      }
    })
    found.on(ORDERS_MESSAGE, (data) => {
      const message = data as OrdersMessage | null
      if (!message || !Array.isArray(message.orders))
        return
      keepOrders(message.orders)
      const event = message.event
      if (event && ORDER_EVENTS.includes(event.type))
        tellGraphs?.(event.type, { player: '', product: event.product ?? '', quantity: Number(event.quantity) || 1 })
    })
  },
} satisfies ClientPlugin
