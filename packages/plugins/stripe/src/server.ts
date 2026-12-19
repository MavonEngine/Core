import type { ServerChannel } from '@geckos.io/server'
import type { AuthHooks } from '@mavonengine/auth/server'
import type { ServerPlugin, ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { Express, Request, RequestHandler, Response } from 'express'
import type { CompleteResponse, ErrorResponse, OrderEvent, OrderInfo, OrdersMessage, OrdersResponse, PlanInfo, PlansResponse, ProductInfo, ProductsResponse, ReturnResult, StripeErrorCode, SubscriptionEvent, SubscriptionInfo, SubscriptionsMessage, SubscriptionsResponse, SubscriptionStatus, UrlResponse } from './protocol'
import type { OrderRecord, SubscriptionRecord } from './store'
import type { LooseSubscription, Stripe } from './stripe'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { mountAdminPages } from './admin'
import { registerStripeNodes } from './nodes'
import { activeSubscription, boughtCount, DEFAULT_PATH, ERROR_MESSAGES, ORDERS_MESSAGE, PLAN_ID_RE, RESULT_PARAM, safeReturnTo, SESSION_PARAM, SUBSCRIPTIONS_MESSAGE } from './protocol'
import StripeStore, { migrations } from './store'
import { createStripeClient, idOf, isStripeError, wholeUnitsOnly } from './stripe'

export { stripeNodes } from './nodes'
export type { StripeNodeSide } from './nodes'
export * from './protocol'
export type { SubscriptionRecord } from './store'
export { isStripeError, signWebhook } from './stripe'
export type { Stripe } from './stripe'

export const PACKAGE = '@mavonengine/stripe'

const AUTH_PACKAGE = '@mavonengine/auth'
const APP_URL_ENV = 'MAVONENGINE_APP_URL'

/** Where the secret key is read from, the first that is set. Never from the options */
export const SECRET_KEY_ENVS = ['MAVONENGINE_STRIPE_SECRET_KEY', 'STRIPE_SECRET_KEY'] as const
/** Where the signing secret of the webhook endpoint is read from, the first that is set */
export const WEBHOOK_SECRET_ENVS = ['MAVONENGINE_STRIPE_WEBHOOK_SECRET', 'STRIPE_WEBHOOK_SECRET'] as const

const MAX_BODY_BYTES = 4 * 1024
/** Stripe's events are a few kB, with room for a subscription with many items */
const MAX_WEBHOOK_BYTES = 1024 * 1024
/** Trips to Stripe one account may start within `STARTS_WINDOW_MS` */
const STARTS_PER_ACCOUNT = 10
const STARTS_WINDOW_MS = 60_000
/** Accounts whose trips are counted at once, so counting them can't fill the memory */
const MAX_COUNTED = 10_000
/** How long what Stripe said of a price is shown before it is asked again */
const PRICE_TTL_MS = 10 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** Stripe sends a webhook again for three days: its id is kept well beyond */
const EVENT_DAYS = 30
const BEARER_RE = /^Bearer\s+(\S+)$/i
const TRAILING_SLASHES_RE = /\/+$/
const SECRET_KEY_RE = /^[sr]k_(?:test|live)_\w+$/
const PRICE_RE = /^price_\w+$/
const CHECKOUT_RE = /^cs_\w{1,250}$/
/** Most of a product one Checkout buys */
const MAX_QUANTITY = 99
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const STATUSES: readonly SubscriptionStatus[] = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
]
/** Subscriptions Stripe still bills or will bill again: an account that has one doesn't get to start another */
const LIVE: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'paused',
]
const INTERVALS = ['day', 'week', 'month', 'year'] as const
const CURRENCY_RE = /^[a-z]{3}$/

/** Metadata of a price in Stripe that makes it a plan of the game, with the plan's id. Set by `createPlan()` */
export const PLAN_METADATA = 'mavonengine_plan'
/** Metadata of a one-time price in Stripe that makes it a product of the game, with the product's id. Set by `createProduct()` */
export const PRODUCT_METADATA = 'mavonengine_product'
/** Metadata of such a price, `true` for a product an account buys once */
export const ONCE_METADATA = 'mavonengine_once'
/** Metadata of such a price with the days a first subscription is free for */
export const TRIAL_METADATA = 'mavonengine_trial_days'

/** A plan players can subscribe to, from the options */
export interface Plan {
  id: string
  /** Name to show. Default the id */
  name: string
  /** Stripe's id of the recurring price, `price_…` */
  price: string
  /** Days the first subscription of an account is free for */
  trialDays?: number
}

/** Something players buy once, from the options or made with `createProduct()` */
export interface Product {
  id: string
  /** Name to show. Default the id */
  name: string
  /** Stripe's id of the one-time price, `price_…` */
  price: string
  /** An account buys it once, like an unlock. Default false: again and again, like gems */
  once?: boolean
}

export interface StripeOptions {
  path: string
  plans: Map<string, Plan>
  products: Map<string, Product>
  /** Let guest accounts subscribe. Default false: a guest that loses its session loses what it pays for */
  guests: boolean
  /** Count a subscription whose last payment failed as active while Stripe still tries to take it. Default false */
  allowPastDue: boolean
  /** Let an account subscribe to more than one plan at once. Default false */
  multiple: boolean
  /** Let players enter a promotion code at Checkout. Default false */
  promotionCodes: boolean
  /** Have Stripe Tax work out the tax at Checkout. Default false */
  automaticTax: boolean
  apiUrl?: string
  apiVersion?: string
}

function firstEnv(names: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  for (const name of names) {
    if (env[name])
      return env[name]
  }
  return undefined
}

/** An https URL, or http to this machine for a stand-in for Stripe in tests. Undefined for anything else */
function endpoint(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
      ? value.replace(TRAILING_SLASHES_RE, '')
      : undefined
  }
  catch {
    return undefined
  }
}

/**
 * The options as the plugin uses them, the secrets from the environment, and what is wrong with either, to log.
 * A plan is `"pro": "price_…"`, or `"pro": { "price": "price_…", "name": "Pro", "trialDays": 7 }`
 */
export function parseOptions(raw: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env): { options: StripeOptions, secretKey?: string, webhookSecret?: string, problems: string[] } {
  const problems: string[] = []
  const plans = new Map<string, Plan>()

  const rawPlans = raw.plans && typeof raw.plans === 'object' && !Array.isArray(raw.plans)
    ? raw.plans as Record<string, unknown>
    : {}
  for (const [id, value] of Object.entries(rawPlans)) {
    if (value === false)
      continue
    if (!PLAN_ID_RE.test(id)) {
      problems.push(`"${id}" can't be a plan's id: use lowercase letters, digits, "_" and "-", starting with a letter`)
      continue
    }
    const plan = (typeof value === 'string'
      ? { price: value }
      : value && typeof value === 'object'
        ? value
        : {}) as Record<string, unknown>
    if (typeof plan.price !== 'string' || !PRICE_RE.test(plan.price)) {
      problems.push(`The plan "${id}" is off, it needs the id of a recurring price as "price": "price_…", from the product's page in Stripe's dashboard`)
      continue
    }
    const trialDays = typeof plan.trialDays === 'number' && Number.isFinite(plan.trialDays) && plan.trialDays >= 1
      ? Math.floor(plan.trialDays)
      : undefined
    plans.set(id, {
      id,
      name: typeof plan.name === 'string' && plan.name
        ? plan.name
        : id,
      price: plan.price,
      ...(trialDays && { trialDays }),
    })
  }

  const products = new Map<string, Product>()
  const rawProducts = raw.products && typeof raw.products === 'object' && !Array.isArray(raw.products)
    ? raw.products as Record<string, unknown>
    : {}
  for (const [id, value] of Object.entries(rawProducts)) {
    if (value === false)
      continue
    if (!PLAN_ID_RE.test(id)) {
      problems.push(`"${id}" can't be a product's id: use lowercase letters, digits, "_" and "-", starting with a letter`)
      continue
    }
    const product = (typeof value === 'string'
      ? { price: value }
      : value && typeof value === 'object'
        ? value
        : {}) as Record<string, unknown>
    if (typeof product.price !== 'string' || !PRICE_RE.test(product.price)) {
      problems.push(`The product "${id}" is off, it needs the id of a one-time price as "price": "price_…", from the product's page in Stripe's dashboard`)
      continue
    }
    products.set(id, {
      id,
      name: typeof product.name === 'string' && product.name
        ? product.name
        : id,
      price: product.price,
      ...(product.once === true && { once: true }),
    })
  }

  // They would be in the game's client bundle, where every player can read them
  let leaked = false
  for (const name of ['secretKey', 'webhookSecret', 'apiKey']) {
    if (name in raw) {
      leaked = true
      problems.push(`"${name}" must not be in mavonengine.json, whose plugin options are built into the game's client. Take it out, roll the key in Stripe's dashboard if the game was ever built with it, and set ${SECRET_KEY_ENVS[0]} and ${WEBHOOK_SECRET_ENVS[0]} in the server's environment instead`)
    }
  }

  let secretKey = leaked
    ? undefined
    : firstEnv(SECRET_KEY_ENVS, env)
  if (secretKey && !SECRET_KEY_RE.test(secretKey)) {
    problems.push(`${SECRET_KEY_ENVS[0]} is no secret key: it starts with "sk_test_" or "sk_live_" (or "rk_" for a restricted key)${secretKey.startsWith('pk_')
      ? '. This one is the publishable key'
      : ''}`)
    secretKey = undefined
  }

  const apiUrl = endpoint(raw.apiUrl)
  if (raw.apiUrl !== undefined && !apiUrl)
    problems.push('"apiUrl" is ignored: it must be https, or http on localhost')

  const { path } = raw
  return {
    options: {
      path: typeof path === 'string' && path.startsWith('/')
        ? path.replace(TRAILING_SLASHES_RE, '')
        : DEFAULT_PATH,
      plans,
      products,
      guests: raw.guests === true,
      allowPastDue: raw.allowPastDue === true,
      multiple: raw.multiple === true,
      promotionCodes: raw.promotionCodes === true,
      automaticTax: raw.automaticTax === true,
      apiUrl,
      apiVersion: typeof raw.apiVersion === 'string' && raw.apiVersion
        ? raw.apiVersion
        : undefined,
    },
    secretKey,
    webhookSecret: leaked
      ? undefined
      : firstEnv(WEBHOOK_SECRET_ENVS, env),
    problems,
  }
}

/** A plan to make in Stripe, see `StripeApi.createPlan()` */
export interface NewPlan {
  /** The plan's id in the game: lowercase letters, digits, `_` and `-`, starting with a letter */
  id: string
  /** Name of the product, as players see it at Checkout and on their invoices */
  name: string
  /** What a period costs, in the currency's smallest unit: 499 for $4.99 */
  amount: number
  /** ISO code, e.g. `usd` */
  currency: string
  /** A period is `intervalCount` of these. Default one `month` */
  interval?: typeof INTERVALS[number]
  intervalCount?: number
  /** Days the first subscription of an account is free for */
  trialDays?: number
}

/** A product to make in Stripe, see `StripeApi.createProduct()` */
export interface NewProduct {
  /** The product's id in the game: lowercase letters, digits, `_` and `-`, starting with a letter */
  id: string
  /** Name of the product, as players see it at Checkout and on their receipt */
  name: string
  /** What one costs, in the currency's smallest unit: 499 for $4.99 */
  amount: number
  /** ISO code, e.g. `usd` */
  currency: string
  /** An account buys it once, like an unlock. Default false */
  once?: boolean
}

/** A plan or product that can't be made or archived, with why in words */
export class PlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanError'
  }
}

/** A request the plugin turns down, with the HTTP status and the code that say why */
export class StripeRequestError extends Error {
  constructor(readonly status: number, readonly code: StripeErrorCode) {
    super(ERROR_MESSAGES[code])
  }
}

/** What a listener on the server is told of an order */
export interface OrderServerEvent {
  /** `purchased` once a purchase is paid, `refunded` once all of it was paid back */
  type: OrderEvent
  /** Id of the account that bought */
  account: string
  order: OrderInfo
}

/** What a listener on the server is told: of a subscription, or of an order (`purchased`, `refunded`) */
export type StripeServerEvent = SubscriptionServerEvent | OrderServerEvent

/** What a listener on the server is told of a subscription */
export interface SubscriptionServerEvent {
  /**
   * `started`, `ended` and `updated` for what happened to the subscription, `paid` for every payment Stripe took for
   * it, the first and each renewal, and `paymentFailed` for one that didn't go through
   */
  type: SubscriptionEvent | 'paid' | 'paymentFailed'
  /** Id of the account whose subscription it is */
  account: string
  subscription: SubscriptionInfo
  /** With `paid` and `paymentFailed`: the amount in the currency's smallest unit */
  invoice?: { id: string, amount: number, currency: string }
}

/**
 * The subscriptions of a server, for the game's code and other plugins: `ctx.plugin('@mavonengine/stripe')`, or
 * `stripe(server)`. Accounts are named by id.
 */
export interface StripeApi {
  /** Whether the plugin has its secret key, a database and the accounts: without, nobody subscribes */
  readonly running: boolean
  /**
   * Stripe's SDK, set up with the server's secret key, for whatever the plugin has no call of its own for:
   * `billing.client?.invoices.list({ customer })`, `billing.client?.coupons.create({ percent_off: 20 })`. Undefined
   * without a secret key. It does what the key may, in the game's Stripe account: never hand it what a player sent
   * unchecked
   */
  readonly client: Stripe | undefined
  /** The plans players can subscribe to: those of the options, and those made with `createPlan()` or in the admin panel */
  plans(): Plan[]
  /**
   * Make a plan: a product in Stripe with a recurring price, which players can subscribe to from then on, without a
   * change to the options. `amount` is in the currency's smallest unit, 499 for $4.99. Rejects with a `PlanError`
   * for a plan that can't be made, e.g. one whose id is taken
   */
  createPlan(plan: NewPlan): Promise<Plan>
  /**
   * Take a plan made with `createPlan()` off sale: its price is archived in Stripe. Who is subscribed stays so and
   * keeps paying. Rejects with a `PlanError` for a plan of the options, which is taken out there
   */
  archivePlan(id: string): Promise<void>
  /** Read the plans from Stripe again, e.g. after changing one in Stripe's dashboard. The server does every 10 minutes */
  refreshPlans(): Promise<Plan[]>
  /** What players buy once: the products of the options, and those made with `createProduct()` or in the admin panel */
  products(): Product[]
  /**
   * Make a product: a product in Stripe with a one-time price, which players can buy from then on. `amount` is in
   * the currency's smallest unit. With `once` an account buys it a single time. Rejects with a `PlanError`
   */
  createProduct(product: NewProduct): Promise<Product>
  /** Take a product made with `createProduct()` off sale. What was bought stays bought */
  archiveProduct(id: string): Promise<void>
  /** What an account bought, the newest first */
  orders(account: string): Promise<OrderInfo[]>
  /** How often an account bought a product and wasn't paid back, counting quantities */
  boughtCount(account: string, product: string): Promise<number>
  hasBought(account: string, product: string): Promise<boolean>
  /** The same without waiting, for a player who is in the game: false for an account that isn't connected */
  owns(account: string, product: string): boolean
  /** What an account has or had, the newest first */
  subscriptions(account: string): Promise<SubscriptionInfo[]>
  /** The active subscription of an account, to `plan` or to any */
  subscription(account: string, plan?: string): Promise<SubscriptionInfo | undefined>
  isSubscribed(account: string, plan?: string): Promise<boolean>
  /**
   * The same without waiting, for a player who is in the game: false for an account that isn't connected.
   * E.g. in a tick, or where a graph asks
   */
  has(account: string, plan?: string): boolean
  /**
   * End the account's subscriptions, to `plan` or all: when the period that is paid for runs out, or right away with
   * `now`, without a refund. Resolves with what the account has after. Rejects with a `StripeRequestError` (404) when
   * there is none, and with the SDK's `StripeError` when Stripe turned it down
   */
  cancel(account: string, options?: { plan?: string, now?: boolean }): Promise<SubscriptionInfo[]>
  /** Take back a cancellation that hasn't run out yet: the subscription renews again */
  resume(account: string, options?: { plan?: string }): Promise<SubscriptionInfo[]>
  /** Ask Stripe for the account's subscriptions and keep what it says, e.g. after changing one in Stripe's dashboard while the server was down */
  sync(account: string): Promise<SubscriptionInfo[]>
  /**
   * Be told what happens: a subscription started, ended or changed, and every payment. E.g. to hand out what a
   * period brings on `paid`. Returns a function that stops it
   */
  on(listener: (event: StripeServerEvent) => void): () => void
  /** Delete what the server keeps of an account, e.g. when the account is deleted. Cancel first: Stripe goes on billing */
  forget(account: string): Promise<void>
}

declare module '@mavonengine/core/Plugins/types' {
  interface ServerPluginApis {
    '@mavonengine/stripe': StripeApi
  }
}

type Account = NonNullable<Awaited<ReturnType<AuthHooks['accountOf']>>>

interface Channel {
  emit(event: string, data: unknown, options?: { reliable?: boolean }): void
}

/** An account with a game open */
interface Connected {
  channels: Set<Channel>
  /** What its games were told, kept so the game and logic graphs can read it without waiting for the database */
  subscriptions: SubscriptionInfo[]
  orders: OrderInfo[]
}

interface StripeState {
  ctx: ServerPluginContext
  options: StripeOptions
  client?: Stripe
  /** The plans players can subscribe to: those of the options and those found in Stripe */
  plans: Map<string, Plan>
  plansLoadedAt: number
  loadingPlans?: Promise<void>
  /** What players buy once: the products of the options and those found in Stripe */
  products: Map<string, Product>
  /** What is wrong with the setup, for the admin panel */
  problems: string[]
  /** Whether the secret key is a test mode key */
  testMode?: boolean
  webhookSecret?: string
  store?: StripeStore
  connected: Map<string, Connected>
  listeners: Set<(event: StripeServerEvent) => void>
  /** What Stripe said of the plans' prices, by price id */
  prices: Map<string, { price: Stripe.Price | undefined, expiresAt: number }>
  starts: Map<string, { count: number, resetAt: number }>
  /** Stripe customers being made, by account, so two requests at once make one */
  customers: Map<string, Promise<string>>
  /** Everything that changes subscriptions runs one after the other, so the newest thing Stripe said is what is kept */
  chain: Promise<unknown>
  sweeper?: ReturnType<typeof setInterval>
  api: StripeApi
}

const STATES = Symbol.for('mavonengine.stripe.states')

function registry(): WeakMap<object, StripeState> {
  return ((globalThis as Record<symbol, unknown>)[STATES] ??= new WeakMap()) as WeakMap<object, StripeState>
}

/** The subscriptions of a server that runs this plugin, for the game's code. Undefined without it */
export function stripe(server: object): StripeApi | undefined {
  return registry().get(server)?.api
}

function serial<T>(state: StripeState, task: () => Promise<T>): Promise<T> {
  const run = state.chain.then(task)
  state.chain = run.catch(() => {})
  return run
}

/** Stripe and the database, or a 503 while the plugin lacks either */
function running(state: StripeState): { client: Stripe, store: StripeStore } {
  if (!state.client || !state.store)
    throw new StripeRequestError(503, 'unavailable')
  return { client: state.client, store: state.store }
}

function isActive(state: StripeState, status: SubscriptionStatus): boolean {
  return status === 'active' || status === 'trialing' || (status === 'past_due' && state.options.allowPastDue)
}

function info(state: StripeState, record: SubscriptionRecord): SubscriptionInfo {
  return {
    id: record.id,
    plan: record.plan,
    status: record.status,
    active: isActive(state, record.status),
    cancelAtPeriodEnd: record.cancelAtPeriodEnd,
    currentPeriodEnd: record.currentPeriodEnd,
  }
}

async function infosOf(state: StripeState, account: string): Promise<SubscriptionInfo[]> {
  return (await state.store?.subscriptionsOf(account) ?? []).map(record => info(state, record))
}

function isoTime(seconds: unknown): string | null {
  return typeof seconds === 'number' && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null
}

/** What Stripe says of a subscription, as the server keeps it */
function recordOf(state: StripeState, subscription: LooseSubscription, account: string, customer: string): SubscriptionRecord {
  const items = subscription.items?.data ?? []
  const prices = items.map(item => item.price?.id).filter((id): id is string => typeof id === 'string')
  const priced = [
    ...state.plans.values(),
  ].find(candidate => prices.includes(candidate.price))
  // What the Checkout said it was for, for a plan whose price changed or was archived since
  const named = subscription.metadata?.plan
  const plan = priced?.id ?? (typeof named === 'string' && PLAN_ID_RE.test(named)
    ? named
    : null)
  const cancelAt = isoTime(subscription.cancel_at)
  return {
    id: subscription.id,
    account,
    customer,
    plan,
    price: prices[0] ?? null,
    status: STATUSES.includes(subscription.status as SubscriptionStatus)
      ? subscription.status as SubscriptionStatus
      // A state Stripe added since: not one the plugin knows to be paid for
      : 'incomplete',
    // The customer portal sets a time to end at instead, on newer API versions
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true || !!cancelAt,
    currentPeriodEnd: cancelAt ?? isoTime(subscription.current_period_end ?? items[0]?.current_period_end),
  }
}

/** Tell the game's listeners and the logic graphs on the server */
function fire(state: StripeState, type: SubscriptionServerEvent['type'], record: SubscriptionRecord, invoice?: SubscriptionServerEvent['invoice']) {
  const { ctx } = state
  const event: SubscriptionServerEvent = {
    type,
    account: record.account,
    subscription: info(state, record),
    ...(invoice && { invoice }),
  }
  for (const listener of state.listeners) {
    try {
      listener(event)
    }
    catch (err) {
      ctx.logger?.error(`Stripe: a listener failed on ${type}: ${String((err as Error)?.stack ?? err)}`)
    }
  }
  // Cores before 0.0.32 have no events for plugins
  if (typeof ctx.triggerGraphEvent !== 'function')
    return
  try {
    ctx.triggerGraphEvent(type, { player: record.account, plan: record.plan ?? '', status: record.status })
  }
  catch (err) {
    ctx.logger?.error(`Stripe: a logic graph failed on ${type}: ${String((err as Error)?.stack ?? err)}`)
  }
}

/** What a change from `before` to `after` is to tell, undefined for nothing a game needs to hear of */
function eventOf(state: StripeState, before: SubscriptionRecord | undefined, after: SubscriptionRecord): SubscriptionEvent | undefined {
  const was = !!before && isActive(state, before.status)
  const is = isActive(state, after.status)
  if (is && !was)
    return 'started'
  if (was && !is)
    return 'ended'
  return is && before && (before.plan !== after.plan || before.status !== after.status || before.cancelAtPeriodEnd !== after.cancelAtPeriodEnd || before.currentPeriodEnd !== after.currentPeriodEnd)
    ? 'updated'
    : undefined
}

function orderInfo(record: OrderRecord): OrderInfo {
  return {
    id: record.id,
    product: record.product,
    quantity: record.quantity,
    amount: record.amount,
    currency: record.currency,
    status: record.status,
    createdAt: record.createdAt,
  }
}

async function ordersOf(state: StripeState, account: string): Promise<OrderInfo[]> {
  return (await state.store?.ordersOf(account) ?? []).map(orderInfo)
}

/** Send an account's games what it bought */
async function tellOrders(state: StripeState, account: string, event?: OrdersMessage['event']) {
  const connected = state.connected.get(account)
  if (!connected)
    return
  connected.orders = await ordersOf(state, account)
  for (const channel of connected.channels) {
    channel.emit(ORDERS_MESSAGE, {
      orders: connected.orders,
      ...(event && { event }),
    } satisfies OrdersMessage, { reliable: true })
  }
}

/** Tell the game's listeners and the logic graphs on the server of an order */
function fireOrder(state: StripeState, type: OrderEvent, record: OrderRecord) {
  const { ctx } = state
  const event: OrderServerEvent = {
    type,
    account: record.account,
    order: orderInfo(record),
  }
  for (const listener of state.listeners) {
    try {
      listener(event)
    }
    catch (err) {
      ctx.logger?.error(`Stripe: a listener failed on ${type}: ${String((err as Error)?.stack ?? err)}`)
    }
  }
  // Cores before 0.0.32 have no events for plugins
  if (typeof ctx.triggerGraphEvent !== 'function')
    return
  try {
    ctx.triggerGraphEvent(type, { player: record.account, product: record.product ?? '', quantity: record.quantity })
  }
  catch (err) {
    ctx.logger?.error(`Stripe: a logic graph failed on ${type}: ${String((err as Error)?.stack ?? err)}`)
  }
}

/**
 * Keep the order of a Checkout that was paid, once however often it is told of: by the page the player came back
 * to and by the webhook. `claimed` is the account the Checkout was looked up for. Undefined for one that isn't paid
 * or is no account's. Run it in `serial()`
 */
async function recordOrder(state: StripeState, session: Record<string, unknown>, claimed?: string): Promise<OrderRecord | undefined> {
  const { store } = running(state)
  const id = idOf(session.id)
  if (!id)
    return undefined
  const known = await store.order(id)
  if (known)
    return known
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required')
    return undefined
  // Only what `POST /buy` started: a Checkout the game made itself with the SDK is the game's to handle
  const made = (session.metadata ?? {}) as Record<string, unknown>
  if (typeof made.product !== 'string' || !PLAN_ID_RE.test(made.product))
    return undefined

  const customer = idOf(session.customer)
  // Set by the server when it made the Checkout: only it and whoever has the Stripe account can
  const account = claimed ?? idOf(session.client_reference_id) ?? (customer
    ? await store.accountOf(customer)
    : undefined)
  if (!account) {
    state.ctx.logger?.debug?.(`Stripe: the Checkout ${id} is of no account, and is left alone`)
    return undefined
  }
  if (customer && !await store.customerOf(account))
    await store.setCustomer(account, customer)

  const metadata = (session.metadata ?? {}) as Record<string, unknown>
  const record: OrderRecord = {
    id,
    account,
    customer: customer ?? null,
    product: typeof metadata.product === 'string' && PLAN_ID_RE.test(metadata.product)
      ? metadata.product
      : null,
    price: typeof metadata.price === 'string'
      ? metadata.price
      : null,
    quantity: Math.min(MAX_QUANTITY, Math.max(1, Math.floor(Number(metadata.quantity)) || 1)),
    amount: typeof session.amount_total === 'number'
      ? session.amount_total
      : 0,
    currency: typeof session.currency === 'string'
      ? session.currency
      : '',
    status: 'paid',
    paymentIntent: idOf(session.payment_intent) ?? null,
    createdAt: new Date().toISOString(),
  }
  await store.addOrder(record)
  await tellOrders(state, account, {
    type: 'purchased',
    id,
    product: record.product,
    quantity: record.quantity,
  })
  state.ctx.logger?.info(`Stripe: ${account} bought ${record.quantity} × ${record.product ?? 'something the game doesn\'t know'} (${id})`)
  fireOrder(state, 'purchased', record)
  return record
}

/** A payment was paid back in full: the order it was for is refunded. Run it in `serial()` */
async function refundOrder(state: StripeState, paymentIntent: string): Promise<void> {
  const { store } = running(state)
  const record = await store.orderOfPayment(paymentIntent)
  if (!record || record.status === 'refunded')
    return
  await store.setOrderStatus(record.id, 'refunded')
  const refunded: OrderRecord = { ...record, status: 'refunded' }
  await tellOrders(state, record.account, {
    type: 'refunded',
    id: record.id,
    product: record.product,
    quantity: record.quantity,
  })
  state.ctx.logger?.info(`Stripe: the order ${record.id} of ${record.account} was refunded`)
  fireOrder(state, 'refunded', refunded)
}

/** Send an account's games what it has now */
async function tell(state: StripeState, account: string, event?: SubscriptionsMessage['event']) {
  const connected = state.connected.get(account)
  if (!connected)
    return
  connected.subscriptions = await infosOf(state, account)
  for (const channel of connected.channels) {
    channel.emit(SUBSCRIPTIONS_MESSAGE, {
      subscriptions: connected.subscriptions,
      ...(event && { event }),
    } satisfies SubscriptionsMessage, { reliable: true })
  }
}

/**
 * Keep what Stripe says of a subscription and tell whoever it concerns. `claimed` is the account a Checkout was
 * started for, for a customer the server doesn't know yet. Undefined for a subscription that is no account's, like
 * one made in Stripe's dashboard for a customer the game never had. Run it in `serial()`
 */
async function apply(state: StripeState, subscription: LooseSubscription, claimed?: string): Promise<SubscriptionRecord | undefined> {
  const { store } = running(state)
  const customer = idOf(subscription.customer)
  if (!customer || typeof subscription.id !== 'string')
    return undefined

  let account = await store.accountOf(customer)
  if (!account) {
    // Set by the server when it made the Checkout: only it and whoever has the Stripe account can
    account = claimed ?? subscription.metadata?.account
    if (!account) {
      state.ctx.logger?.debug?.(`Stripe: the subscription ${subscription.id} is of a customer no account has, and is left alone`)
      return undefined
    }
    await store.setCustomer(account, customer)
  }

  const before = await store.subscription(subscription.id)
  const after = recordOf(state, subscription, account, customer)
  await store.save(after)

  const type = eventOf(state, before, after)
  await tell(state, account, type && { type, id: after.id, plan: after.plan })
  if (type) {
    state.ctx.logger?.info(`Stripe: the subscription ${after.id} of ${account} ${type}${after.plan
      ? ` (${after.plan})`
      : ''}, it is ${after.status}`)
    fire(state, type, after)
  }
  return after
}

/** Ask Stripe what a subscription is now and keep that, whatever order its webhooks come in. Run it in `serial()` */
async function refresh(state: StripeState, id: string, claimed?: string, fallback?: LooseSubscription): Promise<SubscriptionRecord | undefined> {
  const { client } = running(state)
  let subscription: LooseSubscription
  try {
    subscription = await client.subscriptions.retrieve(id) as unknown as LooseSubscription
  }
  catch (err) {
    // Gone at Stripe: what the webhook itself says is the last there is to know
    if (!fallback || !isStripeError(err) || err.statusCode !== 404)
      throw err
    subscription = fallback
  }
  return apply(state, subscription, claimed)
}

/** The subscription an invoice is for. On the invoice until API version 2025-03-31, under its parent since */
function subscriptionOfInvoice(invoice: Record<string, unknown>): string | undefined {
  const parent = invoice.parent as { subscription_details?: { subscription?: unknown } } | null | undefined
  return idOf(invoice.subscription) ?? idOf(parent?.subscription_details?.subscription)
}

/** Do what a webhook tells of. Events the plugin has no use for are taken and left */
async function handleEvent(state: StripeState, event: Stripe.Event): Promise<void> {
  // Read loosely: it comes in the API version of the webhook endpoint, which the SDK's types may not be of
  const object = event.data.object as unknown as Record<string, unknown>
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const id = idOf(object.subscription)
      if (object.mode === 'subscription' && id)
        await refresh(state, id, idOf(object.client_reference_id))
      // Paid, or not yet: a payment that takes days is told of again when it came through
      else if (object.mode === 'payment')
        await recordOrder(state, object)
      return
    }
    case 'charge.refunded': {
      const payment = idOf(object.payment_intent)
      // Part of it paid back leaves the order as it is
      if (object.refunded === true && payment)
        await refundOrder(state, payment)
      return
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed': {
      const id = idOf(object.id)
      if (id)
        await refresh(state, id, undefined, object as unknown as LooseSubscription)
      return
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const id = subscriptionOfInvoice(object)
      const record = id
        ? await refresh(state, id)
        : undefined
      if (!record)
        return
      const paid = event.type === 'invoice.paid'
      const amount = paid
        ? object.amount_paid
        : object.amount_due
      fire(state, paid
        ? 'paid'
        : 'paymentFailed', record, {
        id: idOf(object.id) ?? '',
        amount: typeof amount === 'number'
          ? amount
          : 0,
        currency: typeof object.currency === 'string'
          ? object.currency
          : '',
      })
      break
    }
    default:
      // The plugin has no use for it: taken and left
  }
}

/** The accounts, or a 503 while the project has no auth plugin that runs */
function accounts(state: StripeState): AuthHooks {
  const auth = state.ctx.plugin?.<AuthHooks>(AUTH_PACKAGE)
  if (!auth?.running)
    throw new StripeRequestError(503, 'unavailable')
  return auth
}

/** The account a request is logged in as, by its session: `Authorization: Bearer <token>` */
async function playerOf(state: StripeState, req: Request): Promise<Account> {
  const auth = accounts(state)
  const token = req.headers.authorization?.match(BEARER_RE)?.[1]
  const account = token
    ? await auth.accountOf(token)
    : undefined
  if (!account)
    throw new StripeRequestError(401, 'notLoggedIn')
  if (account.disabledAt)
    throw new StripeRequestError(403, 'accountDisabled')
  return account
}

/** Count a trip to Stripe started by `account`, or throw the 429 once it started too many */
function countStart(state: StripeState, account: string, now: number) {
  const entry = state.starts.get(account)
  if (entry && entry.resetAt > now) {
    if (entry.count >= STARTS_PER_ACCOUNT)
      throw new StripeRequestError(429, 'tooMany')
    entry.count++
    return
  }
  if (state.starts.size >= MAX_COUNTED) {
    for (const [key, other] of state.starts) {
      if (other.resetAt <= now)
        state.starts.delete(key)
    }
    if (state.starts.size >= MAX_COUNTED)
      state.starts.delete(state.starts.keys().next().value!)
  }
  state.starts.set(account, { count: 1, resetAt: now + STARTS_WINDOW_MS })
}

/**
 * The page of the game Stripe sends the browser back to, with how it went in the query. Under the game's `appUrl`,
 * never the request's Host header in production, which whoever sends the request chooses
 */
function returnUrl(state: StripeState, req: Request, returnTo: unknown, result: ReturnResult): string {
  let base = state.ctx.appUrl
  if (!base) {
    if (process.env.NODE_ENV === 'production')
      throw new StripeRequestError(503, 'unavailable')
    base = `${req.protocol}://${req.get('host') ?? 'localhost'}`
  }
  const url = new URL(`${base}${safeReturnTo(returnTo)}`)
  url.searchParams.delete(RESULT_PARAM)
  url.searchParams.delete(SESSION_PARAM)
  url.searchParams.set(RESULT_PARAM, result)
  return url.toString()
}

/** The Stripe customer of an account, made the first time it is asked for. `fresh` makes a new one whatever is kept */
function customerFor(state: StripeState, account: Account, fresh = false): Promise<string> {
  const { client, store } = running(state)
  const making = state.customers.get(account.id)
  if (making)
    return making

  const task = (async () => {
    const known = fresh
      ? undefined
      : await store.customerOf(account.id)
    if (known)
      return known
    const created = await client.customers.create({
      name: account.name,
      ...(account.email && { email: account.email }),
      metadata: { account: account.id },
    })
    await store.setCustomer(account.id, created.id)
    return created.id
  })().finally(() => state.customers.delete(account.id))
  state.customers.set(account.id, task)
  return task
}

/**
 * Do something at Stripe as the account's customer. A customer Stripe no longer has, deleted in its dashboard or
 * made with the keys of test mode, is replaced by a new one
 */
async function withCustomer<T>(state: StripeState, account: Account, use: (customer: string) => Promise<T>): Promise<T> {
  try {
    return await use(await customerFor(state, account))
  }
  catch (err) {
    if (!isStripeError(err) || err.code !== 'resource_missing' || err.param !== 'customer')
      throw err
    state.ctx.logger?.warn(`Stripe: the customer of ${account.id} is gone at Stripe, a new one is made`)
    return use(await customerFor(state, account, true))
  }
}

/** What Stripe says of a price, asked for once in a while. Undefined when Stripe can't be asked */
async function priceOf(state: StripeState, id: string, what: string, now: number): Promise<Stripe.Price | undefined> {
  let cached = state.prices.get(id)
  if (state.client && (!cached || cached.expiresAt <= now)) {
    let price: Stripe.Price | undefined
    try {
      price = await state.client.prices.retrieve(id)
    }
    catch (err) {
      state.ctx.logger?.warn(`Stripe: the price of ${what} could not be read: ${(err as Error)?.message ?? err}`)
    }
    cached = { price, expiresAt: now + PRICE_TTL_MS }
    state.prices.set(id, cached)
  }
  return cached?.price
}

/** A product with what Stripe says it costs. Without that when Stripe can't be asked */
async function productInfo(state: StripeState, product: Product, now: number): Promise<ProductInfo> {
  const price = await priceOf(state, product.price, `the product "${product.id}"`, now)
  return {
    id: product.id,
    name: product.name,
    ...(typeof price?.unit_amount === 'number' && { amount: price.unit_amount }),
    ...(price?.currency && { currency: price.currency }),
    ...(product.once && { once: true }),
  }
}

/** A plan with what Stripe says a period costs. Without that when Stripe can't be asked */
async function planInfo(state: StripeState, plan: Plan, now: number): Promise<PlanInfo> {
  const price = await priceOf(state, plan.price, `the plan "${plan.id}"`, now)
  const interval = INTERVALS.find(candidate => candidate === price?.recurring?.interval)
  return {
    id: plan.id,
    name: plan.name,
    ...(typeof price?.unit_amount === 'number' && { amount: price.unit_amount }),
    ...(price?.currency && { currency: price.currency }),
    ...(interval && { interval, intervalCount: price?.recurring?.interval_count ?? 1 }),
    ...(plan.trialDays && { trialDays: plan.trialDays }),
  }
}

/** Set the account's subscriptions to end with their period, or to go on. Resolves with what it has after */
function setEnding(state: StripeState, account: string, ending: boolean, plan?: string, now = false): Promise<SubscriptionInfo[]> {
  const { client, store } = running(state)
  return serial(state, async () => {
    const live = (await store.subscriptionsOf(account)).filter(record => LIVE.includes(record.status) && (!plan || record.plan === plan))
    const targets = now
      ? live
      : live.filter(record => record.cancelAtPeriodEnd !== ending)
    if (live.length === 0)
      throw new StripeRequestError(404, 'notSubscribed')

    for (const record of targets) {
      await apply(state, (now
        ? await client.subscriptions.cancel(record.id)
        : await client.subscriptions.update(record.id, { cancel_at_period_end: ending })) as unknown as LooseSubscription)
    }
    return infosOf(state, account)
  })
}

/** The same for one subscription, by Stripe's id: what the admin panel's buttons do */
function setSubscriptionEnding(state: StripeState, id: string, ending: boolean): Promise<void> {
  const { client, store } = running(state)
  return serial(state, async () => {
    if (!await store.subscription(id))
      throw new StripeRequestError(404, 'notSubscribed')
    await apply(state, await client.subscriptions.update(id, { cancel_at_period_end: ending }) as unknown as LooseSubscription)
  })
}

/**
 * Read the plans from Stripe: the active recurring prices that say they are one, next to those of the options, which
 * win over one of the same id. Stripe failing leaves the plans as they were
 */
async function loadPlans(state: StripeState): Promise<void> {
  const { client } = state
  if (!client)
    return
  const now = Date.now()
  state.plansLoadedAt = now
  const found = new Map(state.options.plans)
  const products = new Map(state.options.products)
  try {
    const list = await client.prices.list({
      active: true,
      limit: 100,
      expand: ['data.product'],
    })
    for (const price of list.data) {
      state.prices.set(price.id, { price, expiresAt: now + PRICE_TTL_MS })
      const product = price.product
      if (typeof product !== 'object' || product.deleted || !product.active)
        continue
      const item = price.metadata?.[PRODUCT_METADATA]
      if (price.type === 'one_time') {
        if (item && PLAN_ID_RE.test(item) && !products.has(item)) {
          products.set(item, {
            id: item,
            name: product.name,
            price: price.id,
            ...(price.metadata[ONCE_METADATA] === 'true' && { once: true }),
          })
        }
        continue
      }
      const id = price.metadata?.[PLAN_METADATA]
      if (!id || !PLAN_ID_RE.test(id) || found.has(id))
        continue
      const trialDays = Math.floor(Number(price.metadata[TRIAL_METADATA]))
      found.set(id, {
        id,
        name: product.name,
        price: price.id,
        ...(trialDays >= 1 && { trialDays }),
      })
    }
  }
  catch (err) {
    state.ctx.logger?.warn(`Stripe: the plans and products could not be read from Stripe: ${(err as Error)?.message ?? err}`)
    return
  }
  state.plans = found
  state.products = products
}

/** The plans, read from Stripe again when that was a while ago */
async function freshPlans(state: StripeState, force = false): Promise<Map<string, Plan>> {
  if (!state.loadingPlans && (force || Date.now() - state.plansLoadedAt > PRICE_TTL_MS)) {
    state.loadingPlans = loadPlans(state).finally(() => {
      state.loadingPlans = undefined
    })
  }
  await state.loadingPlans
  return state.plans
}

async function createPlan(state: StripeState, plan: NewPlan): Promise<Plan> {
  const { client } = running(state)
  const { id, amount, intervalCount = 1, trialDays } = plan
  const name = typeof plan.name === 'string'
    ? plan.name.trim()
    : ''
  const currency = String(plan.currency ?? '').toLowerCase()
  const interval = plan.interval ?? 'month'
  if (typeof id !== 'string' || !PLAN_ID_RE.test(id))
    throw new PlanError('A plan\'s id is lowercase letters, digits, "_" and "-", starting with a letter')
  if (!name || name.length > 250)
    throw new PlanError('A plan needs a name')
  if (!Number.isInteger(amount) || amount <= 0)
    throw new PlanError('A plan costs a whole number of the currency\'s smallest unit, above 0')
  if (!CURRENCY_RE.test(currency))
    throw new PlanError('A currency is three letters, e.g. usd')
  if (wholeUnitsOnly(currency) && amount % 100 !== 0)
    throw new PlanError(`Stripe counts ${currency.toUpperCase()} in hundredths that are always 00: ${Math.round(amount / 100) || 1} ${currency.toUpperCase()} is the amount ${(Math.round(amount / 100) || 1) * 100}`)
  if (!INTERVALS.includes(interval) || !Number.isInteger(intervalCount) || intervalCount < 1)
    throw new PlanError('A period is a number of days, weeks, months or years')
  if (trialDays !== undefined && (!Number.isInteger(trialDays) || trialDays < 0))
    throw new PlanError('A trial is a whole number of days')
  if ((await freshPlans(state, true)).has(id))
    throw new PlanError(`There is a plan "${id}" already`)

  const price = await client.prices.create({
    currency,
    unit_amount: amount,
    recurring: { interval, interval_count: intervalCount },
    product_data: {
      name,
      metadata: { [PLAN_METADATA]: id },
    },
    metadata: {
      [PLAN_METADATA]: id,
      ...(trialDays && {
        [TRIAL_METADATA]: String(trialDays),
      }),
    },
  })
  state.ctx.logger?.info(`Stripe: made the plan "${id}", ${name}, as the price ${price.id}`)
  await freshPlans(state, true)
  return state.plans.get(id) ?? {
    id,
    name,
    price: price.id,
    ...(trialDays && { trialDays }),
  }
}

async function archivePlan(state: StripeState, id: string): Promise<void> {
  const { client } = running(state)
  if (state.options.plans.has(id))
    throw new PlanError(`The plan "${id}" is one of the options: take it out of mavonengine.json`)
  const plan = (await freshPlans(state, true)).get(id)
  if (!plan)
    throw new PlanError(`There is no plan "${id}"`)
  await client.prices.update(plan.price, { active: false })
  state.ctx.logger?.info(`Stripe: archived the plan "${id}", the price ${plan.price}`)
  await freshPlans(state, true)
}

async function createProduct(state: StripeState, product: NewProduct): Promise<Product> {
  const { client } = running(state)
  const { id, amount } = product
  const name = typeof product.name === 'string'
    ? product.name.trim()
    : ''
  const currency = String(product.currency ?? '').toLowerCase()
  const once = product.once === true
  if (typeof id !== 'string' || !PLAN_ID_RE.test(id))
    throw new PlanError('A product\'s id is lowercase letters, digits, "_" and "-", starting with a letter')
  if (!name || name.length > 250)
    throw new PlanError('A product needs a name')
  if (!Number.isInteger(amount) || amount <= 0)
    throw new PlanError('A product costs a whole number of the currency\'s smallest unit, above 0')
  if (!CURRENCY_RE.test(currency))
    throw new PlanError('A currency is three letters, e.g. usd')
  if (wholeUnitsOnly(currency) && amount % 100 !== 0)
    throw new PlanError(`Stripe counts ${currency.toUpperCase()} in hundredths that are always 00: ${Math.round(amount / 100) || 1} ${currency.toUpperCase()} is the amount ${(Math.round(amount / 100) || 1) * 100}`)
  await freshPlans(state, true)
  if (state.products.has(id))
    throw new PlanError(`There is a product "${id}" already`)

  const price = await client.prices.create({
    currency,
    unit_amount: amount,
    product_data: {
      name,
      metadata: { [PRODUCT_METADATA]: id },
    },
    metadata: {
      [PRODUCT_METADATA]: id,
      ...(once && { [ONCE_METADATA]: 'true' }),
    },
  })
  state.ctx.logger?.info(`Stripe: made the product "${id}", ${name}, as the price ${price.id}`)
  await freshPlans(state, true)
  return state.products.get(id) ?? {
    id,
    name,
    price: price.id,
    ...(once && { once }),
  }
}

async function archiveProduct(state: StripeState, id: string): Promise<void> {
  const { client } = running(state)
  if (state.options.products.has(id))
    throw new PlanError(`The product "${id}" is one of the options: take it out of mavonengine.json`)
  await freshPlans(state, true)
  const product = state.products.get(id)
  if (!product)
    throw new PlanError(`There is no product "${id}"`)
  await client.prices.update(product.price, { active: false })
  state.ctx.logger?.info(`Stripe: archived the product "${id}", the price ${product.price}`)
  await freshPlans(state, true)
}

function createState(ctx: ServerPluginContext): StripeState {
  const state = {
    ctx,
    options: parseOptions({}, {}).options,
    plans: new Map(),
    products: new Map(),
    plansLoadedAt: 0,
    problems: [],
    connected: new Map(),
    listeners: new Set(),
    prices: new Map(),
    starts: new Map(),
    customers: new Map(),
    chain: Promise.resolve(),
  } as unknown as StripeState

  state.api = {
    get running() {
      return !!state.client && !!state.store && !!state.ctx.plugin?.<AuthHooks>(AUTH_PACKAGE)?.running
    },
    get client() {
      return state.client
    },
    plans: () => [
      ...state.plans.values(),
    ],
    createPlan: plan => createPlan(state, plan),
    archivePlan: id => archivePlan(state, id),
    products: () => [
      ...state.products.values(),
    ],
    createProduct: product => createProduct(state, product),
    archiveProduct: id => archiveProduct(state, id),
    orders: account => ordersOf(state, account),
    boughtCount: async (account, product) => await state.store?.boughtCount(account, product) ?? 0,
    hasBought: async (account, product) => (await state.store?.boughtCount(account, product) ?? 0) > 0,
    owns: (account, product) => boughtCount(state.connected.get(account)?.orders ?? [], product) > 0,
    refreshPlans: async () => [
      ...(await freshPlans(state, true)).values(),
    ],
    subscriptions: account => infosOf(state, account),
    subscription: async (account, plan) => activeSubscription(await infosOf(state, account), plan),
    isSubscribed: async (account, plan) => !!activeSubscription(await infosOf(state, account), plan),
    has: (account, plan) => !!activeSubscription(state.connected.get(account)?.subscriptions ?? [], plan),
    cancel: async (account, options = {}) => setEnding(state, account, true, options.plan, options.now === true),
    resume: async (account, options = {}) => setEnding(state, account, false, options.plan),
    sync: async (account) => {
      const { client, store } = running(state)
      return serial(state, async () => {
        const customer = await store.customerOf(account)
        if (!customer)
          return []
        const list = await client.subscriptions.list({ customer, status: 'all', limit: 100 })
        for (const subscription of list.data)
          await apply(state, subscription as unknown as LooseSubscription)
        return infosOf(state, account)
      })
    },
    on: (listener) => {
      state.listeners.add(listener)
      return () => void state.listeners.delete(listener)
    },
    forget: async (account) => {
      const store = state.store
      if (!store)
        return
      await serial(state, async () => {
        await store.forget(account)
        await tell(state, account)
        await tellOrders(state, account)
      })
    },
  }
  return state
}

function readBody(req: Request, max: number): Promise<Buffer> {
  // A body parser of the game's that ran first took the bytes: only what it kept of them as they were will do
  const parsed: unknown = (req as { body?: unknown }).body
  if (Buffer.isBuffer(parsed))
    return Promise.resolve(parsed)
  if (req.readableEnded)
    return Promise.reject(new Error('the body was read already, by a body parser mounted before the plugin\'s routes'))

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max) {
        reject(new StripeRequestError(413, 'invalid'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const parsed: unknown = (req as { body?: unknown }).body
  if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed) && !Array.isArray(parsed))
    return parsed as Record<string, unknown>
  try {
    const body = (await readBody(req, MAX_BODY_BYTES)).toString('utf8')
    const json: unknown = body
      ? JSON.parse(body)
      : {}
    if (!json || typeof json !== 'object' || Array.isArray(json))
      throw new Error('not an object')
    return json as Record<string, unknown>
  }
  catch (err) {
    throw err instanceof StripeRequestError
      ? err
      : new StripeRequestError(400, 'invalid')
  }
}

/** Registered symbol core reads a route's description from */
const ROUTE_DOC = Symbol.for('mavonengine.routeDoc')

function describe(doc: { summary: string, description?: string, params?: Record<string, string>, response?: string }): RequestHandler {
  const handler: RequestHandler = (_req, _res, next) => next()
  ;(handler as unknown as Record<symbol, unknown>)[ROUTE_DOC] = doc
  return handler
}

/** The text of `code` in the language a request asks for, where the game's core has translations. Else in English */
function say(state: StripeState, req: Request, code: StripeErrorCode): string {
  const { ctx } = state
  if (typeof ctx.t !== 'function' || typeof ctx.requestLocale !== 'function')
    return ERROR_MESSAGES[code]
  return ctx.t(`error.${code}`, undefined, ctx.requestLocale(req))
}

/** Run a route, answering a StripeRequestError with its status, Stripe's refusals with 502 and anything else with 500 */
function route(state: StripeState, handle: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    handle(req, res).catch((err: unknown) => {
      const refuse = (status: number, code: StripeErrorCode) => res.status(status).json({
        error: say(state, req, code),
        code,
      } satisfies ErrorResponse)
      if (err instanceof StripeRequestError) {
        refuse(err.status, err.code)
        return
      }
      if (isStripeError(err)) {
        state.ctx.logger?.warn(`Stripe: ${req.method} ${req.path} failed, Stripe said: ${err.message}`)
        refuse(502, 'stripe')
        return
      }
      state.ctx.logger?.error(`Stripe: ${req.method} ${req.path} failed: ${String((err as Error)?.stack ?? err)}`)
      refuse(500, 'failed')
    })
  }
}

export function mountStripeApi(app: Express, state: StripeState) {
  const { path } = state.options
  const log = () => state.ctx.logger

  app.get(`${path}/plans`, describe({
    summary: 'The plans players can subscribe to, to make buttons of',
    response: '`{ plans }`, each with `id` and `name`, and what Stripe says a period costs: `amount` in the currency\'s smallest unit, `currency`, `interval` and `intervalCount`',
  }), route(state, async (_req, res) => {
    const plans = await freshPlans(state)
    const now = Date.now()
    res.json({
      plans: await Promise.all([
        ...plans.values(),
      ].map(plan => planInfo(state, plan, now))),
    } satisfies PlansResponse)
  }))

  app.get(`${path}/subscriptions`, describe({
    summary: 'The subscriptions of the account that is logged in',
    description: 'Sent with the session (`Authorization: Bearer <token>`). What the server keeps, the newest first: Stripe isn\'t asked.',
    response: '`{ subscriptions }`, each with `id`, `plan`, `status`, `active`, `cancelAtPeriodEnd` and `currentPeriodEnd`. 401 without a session',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    running(state)
    res.json({ subscriptions: await infosOf(state, account.id) } satisfies SubscriptionsResponse)
  }))

  app.post(`${path}/checkout`, describe({
    summary: 'Start subscribing to a plan, at Stripe\'s Checkout',
    description: 'Send `{ "plan": "pro", "returnTo": "/play" }` with the session. `plan` may be left out when the server has one plan; `returnTo` is the path of the game\'s page to come back to.',
    response: '`{ url }`, Stripe\'s page to send the browser to. 401 without a session, 403 for a guest, 404 for an unknown plan, 409 for an account that is subscribed already, 429 after too many from one account',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    const { client, store } = running(state)
    if (account.guest && !state.options.guests)
      throw new StripeRequestError(403, 'guest')
    const body = await readJson(req)

    const plans = await freshPlans(state)
    const plan = typeof body.plan === 'string' && body.plan
      ? plans.get(body.plan)
      : plans.size === 1
        ? plans.values().next().value
        : undefined
    if (!plan)
      throw new StripeRequestError(404, 'unknownPlan')

    const known = await store.subscriptionsOf(account.id, 100)
    if (known.some(record => LIVE.includes(record.status) && (!state.options.multiple || record.plan === plan.id)))
      throw new StripeRequestError(409, 'alreadySubscribed')
    countStart(state, account.id, Date.now())

    const session = await withCustomer(state, account, customer => client.checkout.sessions.create({
      mode: 'subscription',
      customer,
      client_reference_id: account.id,
      line_items: [
        { price: plan.price, quantity: 1 },
      ],
      // Stripe fills the id in, and only takes its placeholder as it is: not encoded
      success_url: `${returnUrl(state, req, body.returnTo, 'success')}&${SESSION_PARAM}={CHECKOUT_SESSION_ID}`,
      cancel_url: returnUrl(state, req, body.returnTo, 'cancelled'),
      subscription_data: {
        metadata: { account: account.id, plan: plan.id },
        // Once per account, or cancelling and subscribing again would be free for ever
        trial_period_days: known.length === 0
          ? plan.trialDays
          : undefined,
      },
      allow_promotion_codes: state.options.promotionCodes || undefined,
      ...(state.options.automaticTax && {
        automatic_tax: { enabled: true },
        // Stripe Tax needs to know where the customer is, and keeps what Checkout asks
        customer_update: { address: 'auto', name: 'auto' },
      }),
    }))
    if (typeof session.url !== 'string')
      throw new TypeError('Stripe answered a Checkout without a page to go to')
    res.json({ url: session.url } satisfies UrlResponse)
  }))

  app.post(`${path}/checkout/complete`, describe({
    summary: 'Tell the server the browser is back from a Checkout that was paid',
    description: 'Send `{ "session": "cs_…" }`, the `stripe_session` the page came back with, with the session of the account. The server asks Stripe for the Checkout and keeps its subscription or its order, without waiting for the webhook.',
    response: '`{ subscriptions, orders }` as the account has them now, and the `order` when the Checkout was a purchase. 404 for a Checkout that isn\'t this account\'s',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    const { client } = running(state)
    const { session: id } = await readJson(req)
    if (typeof id !== 'string' || !CHECKOUT_RE.test(id))
      throw new StripeRequestError(400, 'invalid')
    countStart(state, account.id, Date.now())

    let session: Stripe.Checkout.Session
    try {
      session = await client.checkout.sessions.retrieve(id)
    }
    catch (err) {
      if (isStripeError(err) && err.statusCode === 404)
        throw new StripeRequestError(404, 'noCheckout')
      throw err
    }
    // Someone else's Checkout says nothing of this account, whoever knows its id
    if (session.client_reference_id !== account.id || (session.mode !== 'subscription' && session.mode !== 'payment'))
      throw new StripeRequestError(404, 'noCheckout')

    const subscription = idOf(session.subscription)
    let order: OrderRecord | undefined
    if (session.status === 'complete' && session.mode === 'payment')
      order = await serial(state, () => recordOrder(state, session as unknown as Record<string, unknown>, account.id))
    else if (session.status === 'complete' && subscription)
      await serial(state, () => refresh(state, subscription, account.id))
    res.json({
      subscriptions: await infosOf(state, account.id),
      orders: await ordersOf(state, account.id),
      ...(order && {
        order: orderInfo(order),
      }),
    } satisfies CompleteResponse)
  }))

  app.get(`${path}/me`, describe({
    summary: 'Everything of the account that is logged in: its subscriptions and what it bought',
    description: 'Sent with the session (`Authorization: Bearer <token>`). What the game\'s client plugin asks when it loads.',
    response: '`{ subscriptions, orders }`. 401 without a session',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    running(state)
    res.json({
      subscriptions: await infosOf(state, account.id),
      orders: await ordersOf(state, account.id),
    } satisfies SubscriptionsResponse & OrdersResponse)
  }))

  app.get(`${path}/products`, describe({
    summary: 'What players can buy once, to make buttons of',
    response: '`{ products }`, each with `id` and `name`, what Stripe says it costs (`amount` in the currency\'s smallest unit, `currency`) and `once` for one an account buys a single time',
  }), route(state, async (_req, res) => {
    await freshPlans(state)
    const now = Date.now()
    res.json({
      products: await Promise.all([
        ...state.products.values(),
      ].map(product => productInfo(state, product, now))),
    } satisfies ProductsResponse)
  }))

  app.get(`${path}/orders`, describe({
    summary: 'What the account that is logged in bought',
    description: 'Sent with the session (`Authorization: Bearer <token>`). The newest first.',
    response: '`{ orders }`, each with `id`, `product`, `quantity`, `amount`, `currency`, `status` (`paid` or `refunded`) and `createdAt`. 401 without a session',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    running(state)
    res.json({ orders: await ordersOf(state, account.id) } satisfies OrdersResponse)
  }))

  app.post(`${path}/buy`, describe({
    summary: 'Start buying a product, at Stripe\'s Checkout',
    description: 'Send `{ "product": "gems-500", "quantity": 1, "returnTo": "/shop" }` with the session. `quantity` is 1 to 99, default 1; `returnTo` is the path of the game\'s page to come back to.',
    response: '`{ url }`, Stripe\'s page to send the browser to. 401 without a session, 403 for a guest, 404 for an unknown product, 409 for a product the account has that is bought once, 429 after too many from one account',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    const { client, store } = running(state)
    if (account.guest && !state.options.guests)
      throw new StripeRequestError(403, 'guest')
    const body = await readJson(req)

    await freshPlans(state)
    const product = typeof body.product === 'string'
      ? state.products.get(body.product)
      : undefined
    if (!product)
      throw new StripeRequestError(404, 'unknownProduct')
    const asked = body.quantity === undefined
      ? 1
      : body.quantity
    if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1 || asked > MAX_QUANTITY)
      throw new StripeRequestError(400, 'invalid')
    const quantity = product.once
      ? 1
      : asked
    if (product.once && await store.boughtCount(account.id, product.id) > 0)
      throw new StripeRequestError(409, 'alreadyBought')
    countStart(state, account.id, Date.now())

    // What the order is of, read back when the Checkout is paid
    const metadata = {
      account: account.id,
      product: product.id,
      price: product.price,
      quantity: String(quantity),
    }
    const session = await withCustomer(state, account, customer => client.checkout.sessions.create({
      mode: 'payment',
      customer,
      client_reference_id: account.id,
      line_items: [
        { price: product.price, quantity },
      ],
      // Stripe fills the id in, and only takes its placeholder as it is: not encoded
      success_url: `${returnUrl(state, req, body.returnTo, 'success')}&${SESSION_PARAM}={CHECKOUT_SESSION_ID}`,
      cancel_url: returnUrl(state, req, body.returnTo, 'cancelled'),
      metadata,
      payment_intent_data: { metadata },
      allow_promotion_codes: state.options.promotionCodes || undefined,
      ...(state.options.automaticTax && {
        automatic_tax: { enabled: true },
        customer_update: { address: 'auto', name: 'auto' },
      }),
    }))
    if (typeof session.url !== 'string')
      throw new TypeError('Stripe answered a Checkout without a page to go to')
    res.json({ url: session.url } satisfies UrlResponse)
  }))

  app.post(`${path}/portal`, describe({
    summary: 'Open Stripe\'s customer portal for the account that is logged in',
    description: 'Send `{ "returnTo": "/account" }`, optional, with the session. In the portal the player changes how they pay, sees invoices and cancels, as far as the portal\'s settings in Stripe\'s dashboard allow.',
    response: '`{ url }`, Stripe\'s page to send the browser to. 404 for an account that never went to pay',
  }), route(state, async (req, res) => {
    const account = await playerOf(state, req)
    const { client, store } = running(state)
    const body = await readJson(req)
    const customer = await store.customerOf(account.id)
    if (!customer)
      throw new StripeRequestError(404, 'noCustomer')
    countStart(state, account.id, Date.now())

    const session = await client.billingPortal.sessions.create({
      customer,
      return_url: returnUrl(state, req, body.returnTo, 'portal'),
    })
    if (typeof session.url !== 'string')
      throw new TypeError('Stripe answered a portal session without a page to go to')
    res.json({ url: session.url } satisfies UrlResponse)
  }))

  for (const [name, ending] of [
    ['cancel', true],
    ['resume', false],
  ] as const) {
    app.post(`${path}/${name}`, describe({
      summary: ending
        ? 'Cancel the subscription of the account that is logged in'
        : 'Take back a cancellation that hasn\'t run out yet',
      description: ending
        ? 'Sent with the session, with `{ "plan": "pro" }` to cancel only that plan. The subscription stays active until the period that is paid for runs out, and doesn\'t renew.'
        : 'Sent with the session, with `{ "plan": "pro" }` for only that plan. The subscription renews again.',
      response: '`{ subscriptions }` as the account has them now. 404 for an account without a subscription',
    }), route(state, async (req, res) => {
      const account = await playerOf(state, req)
      const body = await readJson(req)
      countStart(state, account.id, Date.now())
      const subscriptions = await setEnding(state, account.id, ending, typeof body.plan === 'string' && body.plan
        ? body.plan
        : undefined)
      res.json({ subscriptions } satisfies SubscriptionsResponse)
    }))
  }

  app.post(`${path}/webhook`, describe({
    summary: 'Where Stripe tells the server what happened to a subscription',
    description: 'The endpoint to add in Stripe\'s dashboard. Only takes what is signed with the endpoint\'s signing secret. Not for the game to call.',
    response: '`{ received: true }`. 400 for a wrong signature, 503 while the server has no signing secret, 500 when it couldn\'t be handled: Stripe sends it again',
  }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    void (async () => {
      const { webhookSecret, store } = state
      if (!webhookSecret || !store || !state.client) {
        res.status(503).json({ error: 'The webhook is not set up' })
        return
      }

      let event: Stripe.Event
      try {
        // An HMAC of the time and the body exactly as it was sent, with the endpoint's signing secret, at most five
        // minutes old, which keeps a recorded webhook from being sent again later
        event = state.client.webhooks.constructEvent(await readBody(req, MAX_WEBHOOK_BYTES), req.get('stripe-signature') ?? '', webhookSecret)
      }
      catch (err) {
        log()?.warn(`Stripe: a webhook was turned down: ${(err as Error)?.message ?? err}`)
        res.status(isStripeError(err) || err instanceof StripeRequestError
          ? 400
          : 500).json({ error: 'The webhook was not taken' })
        return
      }

      await serial(state, async () => {
        // Stripe sends an event again when the answer to it got lost
        if (await store.handled(event.id))
          return
        await handleEvent(state, event)
        await store.markHandled(event.id)
      })
      res.json({ received: true })
    })().catch((err: unknown) => {
      log()?.error(`Stripe: a webhook could not be handled, Stripe will send it again: ${String((err as Error)?.stack ?? err)}`)
      if (!res.headersSent)
        res.status(500).json({ error: 'The webhook could not be handled' })
    })
  })
}

const plugin = {
  name: 'Stripe',
  migrations,
  /** Other plugins get it as `ctx.plugin('@mavonengine/stripe')`, the game's code with `stripe(server)` */
  api(ctx: ServerPluginContext): StripeApi {
    const state = createState(ctx)
    registry().set(ctx.server, state)
    return state.api
  },
  setup(ctx: ServerPluginContext) {
    let state = registry().get(ctx.server)
    if (!state)
      registry().set(ctx.server, state = createState(ctx))
    const here = state
    here.ctx = ctx

    const { options, secretKey, webhookSecret, problems } = parseOptions(ctx.options)
    here.options = options
    here.plans = new Map(options.plans)
    here.products = new Map(options.products)
    here.problems = problems
    for (const problem of problems)
      ctx.logger?.error(`Stripe: ${problem}`)

    // The plugin's texts, for the project to translate. Missing on cores before 0.0.32, which get them in English
    ctx.translations?.({
      en: { error: ERROR_MESSAGES },
    })
    registerStripeNodes(ctx, {
      subscriptions: player => here.connected.get(player)?.subscriptions ?? [],
      orders: player => here.connected.get(player)?.orders ?? [],
    })

    if (!ctx.plugin?.(AUTH_PACKAGE))
      ctx.logger?.error('Stripe: no auth plugin, so there are no accounts to subscribe. Install @mavonengine/auth')
    if (!ctx.db) {
      ctx.logger?.error('Stripe: no database, so nobody can subscribe. Install a database plugin such as @mavonengine/sqlite')
      problems.push('The server has no database. Install a database plugin such as @mavonengine/sqlite')
      return
    }
    here.store = new StripeStore(ctx.db, name => ctx.table(name))
    if (!secretKey) {
      ctx.logger?.error(`Stripe: no secret key, so nobody can subscribe. Set ${SECRET_KEY_ENVS[0]} in the server's environment`)
      problems.push(`The server has no secret key. Set ${SECRET_KEY_ENVS[0]} in its environment`)
      return
    }
    here.client = createStripeClient({ secretKey, apiUrl: options.apiUrl, apiVersion: options.apiVersion })
    here.webhookSecret = webhookSecret

    const production = process.env.NODE_ENV === 'production'
    const live = secretKey.includes('_live_')
    here.testMode = !live
    if (production && !live)
      ctx.logger?.warn('Stripe: the secret key is a test mode key, so nobody is charged')
    else if (!production && live)
      ctx.logger?.warn('Stripe: the secret key is a live key outside of production: subscribing charges real cards')
    if (!ctx.appUrl && production) {
      ctx.logger?.error(`Stripe: set "appUrl" in mavonengine.json (or ${APP_URL_ENV}): until then nobody can subscribe, since Stripe has nowhere to send players back to`)
      problems.push(`The game has no "appUrl" in mavonengine.json (or ${APP_URL_ENV}), so Stripe has nowhere to send players back to`)
    }
    const endpoint = `${ctx.appUrl ?? 'https://<your game>'}${options.path}/webhook`
    if (!webhookSecret) {
      ctx.logger?.warn(`Stripe: no signing secret for webhooks (${WEBHOOK_SECRET_ENVS[0]}), so the server doesn't hear of renewals, failed payments and cancellations. Add the endpoint ${endpoint} in Stripe's dashboard`)
      problems.push(`The server has no signing secret for webhooks (${WEBHOOK_SECRET_ENVS[0]}), so it doesn't hear of renewals, failed payments and cancellations. Add the endpoint ${endpoint} in Stripe's dashboard`)
    }
    else if (ctx.appUrl) {
      ctx.logger?.info(`Stripe: its webhook endpoint is ${endpoint}`)
    }
    // With those made in the admin panel, which Stripe keeps
    void freshPlans(here, true).then((plans) => {
      if (plans.size === 0) {
        ctx.logger?.warn('Stripe: there is no plan to subscribe to. Make one in the admin panel, or see "plans" in the plugin\'s options')
        return
      }
      ctx.logger?.info(`Stripe: players can subscribe to ${[
        ...plans.keys(),
      ].join(', ')}`)
    })

    const store = here.store
    const sweep = () => void store.forgetEvents(new Date(Date.now() - EVENT_DAYS * DAY_MS).toISOString()).catch((err: unknown) => {
      ctx.logger?.warn(`Stripe: old webhooks could not be forgotten: ${(err as Error)?.message ?? err}`)
    })
    sweep()
    here.sweeper = setInterval(sweep, DAY_MS)
    here.sweeper.unref?.()
  },
  http(app: Express, ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (!state)
      return
    mountStripeApi(app, state)

    // Missing on a @mavonengine/core from before the admin panel
    if (!ctx.admin)
      return
    mountAdminPages(app, ctx.admin, {
      client: () => state.client,
      store: () => state.store,
      plans: () => freshPlans(state),
      products: async () => {
        await freshPlans(state)
        return state.products
      },
      productFromOptions: id => state.options.products.has(id),
      productInfo: product => productInfo(state, product, Date.now()),
      createProduct: product => createProduct(state, product),
      archiveProduct: id => archiveProduct(state, id),
      fromOptions: id => state.options.plans.has(id),
      planInfo: plan => planInfo(state, plan, Date.now()),
      createPlan: plan => createPlan(state, plan),
      archivePlan: id => archivePlan(state, id),
      setEnding: (id, ending) => setSubscriptionEnding(state, id, ending),
      isActive: status => isActive(state, status),
      accountName: async id => (await state.ctx.plugin?.<AuthHooks>(AUTH_PACKAGE)?.account(id).catch(() => undefined))?.name,
      testMode: () => state.testMode,
      problems: () => state.problems,
      logger: ctx.logger,
    })
  },
  onConnection(channel: ServerChannel, _client: unknown, ctx: ServerPluginContext) {
    const identity = ctx.identity(channel)
    const state = registry().get(ctx.server)
    if (!identity || !state)
      return
    let connected = state.connected.get(identity.id)
    if (!connected) {
      state.connected.set(identity.id, connected = {
        channels: new Set(),
        subscriptions: [],
        orders: [],
      })
    }
    connected.channels.add(channel)
    if (!state.store)
      return
    // After what is under way, so the list is what the last change left
    serial(state, async () => {
      await tell(state, identity.id)
      await tellOrders(state, identity.id)
    }).catch((err: unknown) => {
      ctx.logger?.error(`Stripe: could not load the subscriptions of ${identity.id}: ${(err as Error)?.message ?? err}`)
    })
  },
  onDisconnect(channel: ServerChannel, ctx: ServerPluginContext) {
    const identity = ctx.identity(channel)
    const state = registry().get(ctx.server)
    const connected = identity && state?.connected.get(identity.id)
    if (!state || !connected)
      return
    connected.channels.delete(channel)
    if (connected.channels.size === 0)
      state.connected.delete(identity!.id)
  },
  destroy(ctx: ServerPluginContext) {
    const state = registry().get(ctx.server)
    if (state?.sweeper)
      clearInterval(state.sweeper)
    registry().delete(ctx.server)
  },
} satisfies ServerPlugin

export default plugin
