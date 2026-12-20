import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { AddressInfo } from 'node:net'
import type { StripeServerEvent, SubscriptionInfo } from '../src/server'
import authPlugin from '@mavonengine/auth/server'
import { identityOf } from '@mavonengine/core/Networking/identity'
import AdminPanel from '@mavonengine/core/Networking/Server/Admin/AdminPanel'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { planFromForm, productFromForm } from '../src/admin'
import { ORDERS_MESSAGE } from '../src/protocol'
import plugin, { parseOptions, PlanError, signWebhook, SUBSCRIPTIONS_MESSAGE } from '../src/server'
import { memoryDb } from './memoryDb'

const AUTH = '@mavonengine/auth'
const STRIPE = '@mavonengine/stripe'
const SECRET_KEY = 'sk_test_abc123'
const WEBHOOK_SECRET = 'whsec_test'
const ADMIN = 'Bearer admin-token'
/** 2027-01-15 and 2027-02-15, in Unix seconds */
const JAN = 1_800_000_000
const FEB = JAN + 31 * 24 * 60 * 60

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

/** A form body as the fake Stripe reads it: what the plugin sends, nested by `a[b]` */
interface StripeForm {
  [key: string]: unknown
  currency?: string
  unit_amount?: string
  active?: string
  customer?: string
  return_url?: string
  cancel_at_period_end?: string
  recurring?: { interval: string, interval_count: string }
  metadata?: Record<string, string>
  product_data?: { name: string, metadata?: Record<string, string> }
  line_items?: { price: string, quantity: string }[]
  subscription_data?: { trial_period_days?: string, metadata?: Record<string, string> }
}

/** What the fake Stripe keeps: an object with its id */
interface StripeObject { id: string, [key: string]: unknown }

interface FakePrice extends StripeObject { active: boolean, metadata: Record<string, string> }

interface FakeSession extends StripeForm {
  id: string
  status: string
  subscription: string | null
  payment_status?: string
  amount_total?: number
  payment_intent?: string
}

interface Sub {
  [key: string]: unknown
  id: string
  customer?: string
  status: string
  cancel_at_period_end?: boolean
  items: { data: { price: { id?: string }, current_period_end: number }[] }
  metadata?: Record<string, string>
}

/** What the plugin's routes answer: the fields these tests read */
interface Answer {
  [key: string]: unknown
  url: string
  plans: unknown[]
  subscriptions: unknown[]
}

/** A stand-in for Stripe's API: customers, Checkouts and subscriptions the test puts there */
async function fakeStripe() {
  const app = express()
  const requests: { method: string, path: string, body: StripeForm, auth?: string }[] = []
  const customers = new Map<string, StripeObject>()
  const sessions = new Map<string, FakeSession>()
  const subscriptions = new Map<string, Sub>()
  /** Prices made through the API, with their product. Those of the options exist without being listed */
  const prices = new Map<string, FakePrice>()
  const invoices: StripeObject[] = []
  let broken = false

  app.use(express.urlencoded({ extended: true }))
  app.use((req, res, next) => {
    requests.push({
      method: req.method,
      path: req.path,
      body: (req.body ?? {}) as StripeForm,
      auth: req.headers.authorization,
    })
    if (broken || req.headers.authorization !== `Bearer ${SECRET_KEY}`) {
      res.status(broken ? 500 : 401).json({
        error: { message: 'No', type: 'invalid_request_error' },
      })
      return
    }
    next()
  })
  const missing = (res: express.Response, param: string) => res.status(404).json({
    error: { message: `No such ${param}`, code: 'resource_missing', param },
  })

  app.get('/v1/prices', (req, res) => {
    res.json({
      object: 'list',
      has_more: false,
      data: [
        ...prices.values(),
      ].filter(price => price.active),
    })
  })
  app.post('/v1/prices', (req, res) => {
    const body = req.body as StripeForm
    const id = `price_made_${prices.size + 1}`
    const price = {
      id,
      active: true,
      currency: body.currency,
      unit_amount: Number(body.unit_amount),
      type: body.recurring
        ? 'recurring'
        : 'one_time',
      recurring: body.recurring
        ? {
            interval: body.recurring.interval,
            interval_count: Number(body.recurring.interval_count),
          }
        : null,
      metadata: body.metadata ?? {},
      product: {
        id: `prod_${prices.size + 1}`,
        active: true,
        name: body.product_data!.name,
        metadata: body.product_data!.metadata,
      },
    }
    prices.set(id, price)
    res.json(price)
  })
  app.post('/v1/prices/:id', (req, res) => {
    const body = req.body as StripeForm
    const price = prices.get(req.params.id)
    if (!price) {
      missing(res, 'price')
      return
    }
    price.active = body.active !== 'false'
    res.json(price)
  })
  app.get('/v1/prices/:id', (req, res) => {
    res.json(prices.get(req.params.id) ?? {
      id: req.params.id,
      unit_amount: 499,
      currency: 'usd',
      recurring: { interval: 'month', interval_count: 1 },
    })
  })
  app.get('/v1/invoices', (req, res) => {
    const from = req.query.starting_after
      ? invoices.findIndex(invoice => invoice.id === req.query.starting_after) + 1
      : 0
    const limit = Number(req.query.limit ?? 10)
    res.json({
      object: 'list',
      has_more: from + limit < invoices.length,
      data: invoices.slice(from, from + limit),
    })
  })
  app.post('/v1/customers', (req, res) => {
    const body = req.body as StripeForm
    const customer = { id: `cus_${customers.size + 1}`, ...body }
    customers.set(customer.id, customer)
    res.json(customer)
  })
  app.post('/v1/checkout/sessions', (req, res) => {
    const body = req.body as StripeForm
    if (!customers.has(body.customer!)) {
      missing(res, 'customer')
      return
    }
    const session = {
      id: `cs_test_${sessions.size + 1}`,
      status: 'open',
      ...body,
      subscription: null as string | null,
    }
    sessions.set(session.id, session)
    res.json({ ...session, url: `https://checkout.stripe.test/${session.id}` })
  })
  app.get('/v1/checkout/sessions/:id', (req, res) => {
    const session = sessions.get(req.params.id)
    if (session)
      res.json(session)
    else
      missing(res, 'session')
  })
  app.post('/v1/billing_portal/sessions', (req, res) => {
    const body = req.body as StripeForm
    res.json({ id: 'bps_1', url: `https://billing.stripe.test/${body.customer}?return=${encodeURIComponent(body.return_url!)}` })
  })
  app.get('/v1/subscriptions', (req, res) => {
    res.json({
      data: [
        ...subscriptions.values(),
      ].filter(sub => sub.customer === req.query.customer),
    })
  })
  app.get('/v1/subscriptions/:id', (req, res) => {
    const sub = subscriptions.get(req.params.id)
    if (sub)
      res.json(sub)
    else
      missing(res, 'subscription')
  })
  app.post('/v1/subscriptions/:id', (req, res) => {
    const body = req.body as StripeForm
    const sub = subscriptions.get(req.params.id)
    if (!sub) {
      missing(res, 'subscription')
      return
    }
    sub.cancel_at_period_end = body.cancel_at_period_end === 'true'
    res.json(sub)
  })
  app.delete('/v1/subscriptions/:id', (req, res) => {
    const sub = subscriptions.get(req.params.id)
    if (!sub) {
      missing(res, 'subscription')
      return
    }
    sub.status = 'canceled'
    res.json(sub)
  })

  return {
    url: await listen(app),
    requests,
    customers,
    sessions,
    subscriptions,
    prices,
    invoices,
    break: (now = true) => {
      broken = now
    },
    /** The player paid at a Checkout that buys something once. Resolves with the Checkout as Stripe has it then */
    payOnce(sessionId: string, { paid = true }: { paid?: boolean } = {}): FakeSession {
      const session = sessions.get(sessionId)!
      session.status = 'complete'
      session.payment_status = paid
        ? 'paid'
        : 'unpaid'
      session.amount_total = 499 * Number(session.line_items![0]!.quantity)
      session.currency = 'usd'
      session.payment_intent = `pi_${sessionId}`
      return session
    },
    /** The player paid at the Checkout: Stripe makes the subscription. Resolves with it */
    pay(sessionId: string, id = `sub_${subscriptions.size + 1}`): Sub {
      const session = sessions.get(sessionId)!
      const sub: Sub = {
        id,
        customer: session.customer,
        status: session.subscription_data?.trial_period_days ? 'trialing' : 'active',
        cancel_at_period_end: false,
        cancel_at: null,
        // Where API versions since 2025-03-31 have it
        items: {
          data: [
            {
              price: { id: session.line_items![0]!.price },
              current_period_end: FEB,
            },
          ],
        },
        metadata: session.subscription_data?.metadata ?? {},
      }
      subscriptions.set(id, sub)
      session.status = 'complete'
      session.subscription = id
      return sub
    },
  }
}

interface Setup {
  options?: Record<string, unknown>
  appUrl?: string
  secretKey?: string | null
  webhookSecret?: string | null
}

/** The auth plugin on a database and this plugin next to it, with their routes on a real HTTP port */
async function started({ options = {}, appUrl = 'https://game.test', secretKey = SECRET_KEY, webhookSecret = WEBHOOK_SECRET }: Setup = {}) {
  const stripe = await fakeStripe()
  if (secretKey)
    vi.stubEnv('MAVONENGINE_STRIPE_SECRET_KEY', secretKey)
  if (webhookSecret)
    vi.stubEnv('MAVONENGINE_STRIPE_WEBHOOK_SECRET', webhookSecret)

  const db = memoryDb()
  await runPluginMigrations(db, AUTH, authPlugin.migrations)
  await runPluginMigrations(db, STRIPE, plugin.migrations)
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

  const app = express()
  const panel = new AdminPanel({
    adminToken: {
      configured: true,
      matches: candidate => candidate === 'admin-token',
    },
    production: () => false,
  })
  panel.mount(app)

  const graphEvents: { event: string, payload: unknown }[] = []
  const ctx = {
    package: STRIPE,
    options: {
      apiUrl: stripe.url,
      plans: {
        pro: { price: 'price_pro', name: 'Pro' },
        plus: { price: 'price_plus', name: 'Plus', trialDays: 7 },
      },
      products: {
        gems: { price: 'price_gems', name: '500 gems' },
        skin: { price: 'price_skin', name: 'Gold skin', once: true },
      },
      ...options,
    },
    server,
    logger,
    db,
    appUrl,
    table: (name: string) => tableName(STRIPE, name),
    identity: identityOf,
    registerNode: vi.fn(),
    admin: panel.forPlugin(STRIPE),
    triggerGraphEvent: (event: string, payload: unknown) => void graphEvents.push({ event, payload }),
    plugin: (pkg: string) => pkg === AUTH
      ? auth
      : undefined,
  } as unknown as ServerPluginContext
  const api = plugin.api(ctx)
  plugin.setup(ctx)
  // The plans are read from Stripe as the server starts
  await api.refreshPlans().catch(() => {})
  const events: StripeServerEvent[] = []
  api.on(event => void events.push(event))

  authPlugin.http(app, authCtx)
  plugin.http(app, ctx)
  const origin = await listen(app)
  const base = `${origin}/api/stripe`
  closers.push(() => {
    plugin.destroy(ctx)
    authPlugin.destroy(authCtx)
  })

  async function call(method: string, path: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {}
    if (body)
      headers['Content-Type'] = 'application/json'
    if (token)
      headers.Authorization = `Bearer ${token}`
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body
        ? JSON.stringify(body)
        : undefined,
    })
    return { status: res.status, json: await res.json() as Answer }
  }

  /** A page of the admin panel, as its HTML */
  async function page(path: string) {
    const res = await fetch(`${origin}/admin/stripe/${path}`, {
      headers: { Authorization: ADMIN },
    })
    return { status: res.status, html: await res.text() }
  }

  /** A button or form of the admin panel. Resolves with where it sends the admin back to */
  async function press(path: string, form: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const res = await fetch(`${origin}/admin/stripe/actions/${path}`, {
      method: 'POST',
      headers: { 'Authorization': ADMIN, 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(form).toString(),
      redirect: 'manual',
    })
    return { status: res.status, location: res.headers.get('location') ?? '' }
  }

  let sent = 0
  /** Stripe telling the server of something, signed like it signs */
  async function webhook(type: string, object: Record<string, unknown>, { id = `evt_${++sent}`, secret = WEBHOOK_SECRET }: { id?: string, secret?: string } = {}) {
    const payload = JSON.stringify({
      id,
      type,
      data: { object },
    })
    const res = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': signWebhook(payload, secret),
      },
      body: payload,
    })
    return res.status
  }

  /** An account that is logged in */
  async function player(name: string) {
    const session = await auth.signIn('test', `ext-${name}`, { name, email: `${name}@example.com` })
    return { token: session.token, id: session.account.id }
  }

  /** The account subscribes all the way: Checkout, payment, back on the game's page */
  async function subscribed(who: { token: string, id: string }, plan = 'pro') {
    const checkout = await call('POST', '/checkout', who.token, { plan })
    const session = new URL(checkout.json.url).pathname.slice(1)
    const sub = stripe.pay(session)
    await call('POST', '/checkout/complete', who.token, { session })
    return sub
  }

  /** The account buys a product all the way: Checkout, payment, back on the game's page. Resolves with the Checkout's id */
  async function bought(who: { token: string, id: string }, product = 'gems', quantity?: number) {
    const checkout = await call('POST', '/buy', who.token, {
      product,
      ...(quantity && { quantity }),
    })
    const session = new URL(checkout.json.url).pathname.slice(1)
    stripe.payOnce(session)
    await call('POST', '/checkout/complete', who.token, { session })
    return session
  }

  /** A game of the account that is connected. Its `emit` is what the server sent it */
  function connect(account: string) {
    const channel = {
      userData: { id: account },
      emit: vi.fn(),
    }
    plugin.onConnection(channel as never, undefined, ctx)
    return channel
  }

  return {
    stripe,
    api,
    ctx,
    logger,
    events,
    graphEvents,
    call,
    webhook,
    player,
    subscribed,
    bought,
    connect,
    origin,
    page,
    press,
  }
}

function requestsTo(stripe: Awaited<ReturnType<typeof fakeStripe>>, method: string, path: string) {
  return stripe.requests.filter(request => request.method === method && request.path === path)
}

describe('options', () => {
  it('reads plans given as a price or with a name and a trial', () => {
    const { options, problems } = parseOptions({
      plans: {
        pro: 'price_1',
        plus: { price: 'price_2', name: 'Plus', trialDays: 7.9 },
        off: false,
      },
    }, {})

    expect(problems).toEqual([])
    expect([
      ...options.plans.values(),
    ]).toEqual([
      { id: 'pro', name: 'pro', price: 'price_1' },
      {
        id: 'plus',
        name: 'Plus',
        price: 'price_2',
        trialDays: 7,
      },
    ])
    expect(options.path).toBe('/api/stripe')
  })

  it('names what is wrong with a plan and leaves it off', () => {
    const { options, problems } = parseOptions({
      plans: {
        'Pro!': 'price_1',
        'gold': { price: 'prod_1' },
      },
    }, {})

    expect(options.plans.size).toBe(0)
    expect(problems).toHaveLength(2)
    expect(problems[1]).toContain('"gold"')
  })

  it('takes the keys from the environment, and no key that isn\'t a secret key', () => {
    expect(parseOptions({}, { STRIPE_SECRET_KEY: 'sk_live_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' })).toMatchObject({ secretKey: 'sk_live_1', webhookSecret: 'whsec_1' })
    expect(parseOptions({}, { MAVONENGINE_STRIPE_SECRET_KEY: 'rk_test_2', STRIPE_SECRET_KEY: 'sk_live_1' }).secretKey).toBe('rk_test_2')

    const publishable = parseOptions({}, { STRIPE_SECRET_KEY: 'pk_test_1' })
    expect(publishable.secretKey).toBeUndefined()
    expect(publishable.problems[0]).toContain('publishable')
  })

  it('refuses secrets in the options, which are built into the game\'s client', () => {
    const { secretKey, webhookSecret, problems } = parseOptions({ secretKey: 'sk_live_1' }, { STRIPE_SECRET_KEY: 'sk_live_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' })

    expect(secretKey).toBeUndefined()
    expect(webhookSecret).toBeUndefined()
    expect(problems[0]).toContain('must not be in mavonengine.json')
  })

  it('only talks to Stripe over https, or to this machine', () => {
    expect(parseOptions({ apiUrl: 'http://stripe.evil.example' }, {}).options.apiUrl).toBeUndefined()
    expect(parseOptions({ apiUrl: 'http://localhost:12111/' }, {}).options.apiUrl).toBe('http://localhost:12111')
  })
})

describe('plans', () => {
  it('lists the plans with what Stripe says they cost, asking once', async () => {
    const { call, stripe } = await started()

    const first = await call('GET', '/plans')
    await call('GET', '/plans')

    expect(first.json.plans).toEqual([
      {
        id: 'pro',
        name: 'Pro',
        amount: 499,
        currency: 'usd',
        interval: 'month',
        intervalCount: 1,
      },
      {
        id: 'plus',
        name: 'Plus',
        amount: 499,
        currency: 'usd',
        interval: 'month',
        intervalCount: 1,
        trialDays: 7,
      },
    ])
    expect(stripe.requests.filter(request => request.path.startsWith('/v1/prices/'))).toHaveLength(2)
    expect(requestsTo(stripe, 'GET', '/v1/prices')).toHaveLength(1)
  })

  it('lists them without prices when Stripe can\'t be asked', async () => {
    const { call, stripe } = await started()
    stripe.break()

    expect((await call('GET', '/plans')).json.plans[0]).toEqual({ id: 'pro', name: 'Pro' })
  })
})

describe('checkout', () => {
  it('needs an account that is logged in and is no guest', async () => {
    const { call, origin } = await started()
    const guest = await (await fetch(`${origin}/api/auth/guest`, { method: 'POST' })).json() as { token: string }

    expect(await call('POST', '/checkout', undefined, { plan: 'pro' })).toMatchObject({
      status: 401,
      json: { code: 'notLoggedIn' },
    })
    expect(await call('POST', '/checkout', 'nonsense', { plan: 'pro' })).toMatchObject({ status: 401 })
    expect(await call('POST', '/checkout', guest.token, { plan: 'pro' })).toMatchObject({
      status: 403,
      json: { code: 'guest' },
    })
  })

  it('lets guests subscribe when the options say so', async () => {
    const { call, origin } = await started({
      options: { guests: true },
    })
    const guest = await (await fetch(`${origin}/api/auth/guest`, { method: 'POST' })).json() as { token: string }

    expect((await call('POST', '/checkout', guest.token, { plan: 'pro' })).status).toBe(200)
  })

  it('makes the account a customer and sends it to a Checkout for the plan\'s price', async () => {
    const { call, player, stripe } = await started()
    const ada = await player('ada')

    const answer = await call('POST', '/checkout', ada.token, { plan: 'pro', returnTo: '/play?room=3' })

    expect(answer).toMatchObject({
      status: 200,
      json: { url: 'https://checkout.stripe.test/cs_test_1' },
    })
    expect(requestsTo(stripe, 'POST', '/v1/customers')[0].body).toEqual({
      name: 'ada',
      email: 'ada@example.com',
      metadata: { account: ada.id },
    })
    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')[0].body).toEqual({
      mode: 'subscription',
      customer: 'cus_1',
      client_reference_id: ada.id,
      line_items: [
        { price: 'price_pro', quantity: '1' },
      ],
      success_url: 'https://game.test/play?room=3&stripe=success&stripe_session={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://game.test/play?room=3&stripe=cancelled',
      subscription_data: {
        metadata: { account: ada.id, plan: 'pro' },
      },
    })
  })

  it('keeps one customer per account', async () => {
    const { call, player, stripe } = await started()
    const ada = await player('ada')

    await Promise.all([
      call('POST', '/checkout', ada.token, { plan: 'pro' }),
      call('POST', '/checkout', ada.token, { plan: 'plus' }),
    ])
    await call('POST', '/checkout', ada.token, { plan: 'pro' })

    expect(requestsTo(stripe, 'POST', '/v1/customers')).toHaveLength(1)
    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')).toHaveLength(3)
  })

  it('makes a new customer when Stripe no longer has the one that is kept', async () => {
    const { call, player, stripe } = await started()
    const ada = await player('ada')
    await call('POST', '/checkout', ada.token, { plan: 'pro' })
    stripe.customers.clear()

    const answer = await call('POST', '/checkout', ada.token, { plan: 'pro' })

    expect(answer.status).toBe(200)
    expect(requestsTo(stripe, 'POST', '/v1/customers')).toHaveLength(2)
    expect(stripe.sessions.get('cs_test_2')!.customer).toBe('cus_1')
  })

  it('only comes back to the game\'s own site', async () => {
    const { call, player, stripe } = await started()
    const ada = await player('ada')

    await call('POST', '/checkout', ada.token, { plan: 'pro', returnTo: '//evil.example/pay' })

    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')[0].body.cancel_url).toBe('https://game.test/?stripe=cancelled')
  })

  it('turns down a plan the server doesn\'t have, and picks the only one when none is named', async () => {
    const { call, player } = await started()
    const ada = await player('ada')
    expect(await call('POST', '/checkout', ada.token, { plan: 'gold' })).toMatchObject({
      status: 404,
      json: { code: 'unknownPlan' },
    })
    expect(await call('POST', '/checkout', ada.token, {})).toMatchObject({ status: 404 })

    const single = await started({
      options: {
        plans: { pro: 'price_pro' },
      },
    })
    const bob = await single.player('bob')
    expect((await single.call('POST', '/checkout', bob.token, {})).status).toBe(200)
  })

  it('gives the trial of a plan once per account', async () => {
    const { call, player, stripe, subscribed, api } = await started()
    const ada = await player('ada')

    await subscribed(ada, 'plus')
    expect(stripe.sessions.get('cs_test_1')!.subscription_data!.trial_period_days).toBe('7')
    expect((await api.subscription(ada.id))?.status).toBe('trialing')

    await api.cancel(ada.id, { now: true })
    await call('POST', '/checkout', ada.token, { plan: 'plus' })
    expect(stripe.sessions.get('cs_test_2')!.subscription_data!.trial_period_days).toBeUndefined()
  })

  it('doesn\'t start a second subscription for an account that has one', async () => {
    const { call, player, subscribed } = await started()
    const ada = await player('ada')
    await subscribed(ada)

    expect(await call('POST', '/checkout', ada.token, { plan: 'plus' })).toMatchObject({
      status: 409,
      json: { code: 'alreadySubscribed' },
    })
  })

  it('lets an account have one of each plan with "multiple"', async () => {
    const { call, player, subscribed } = await started({
      options: { multiple: true },
    })
    const ada = await player('ada')
    await subscribed(ada)

    expect((await call('POST', '/checkout', ada.token, { plan: 'plus' })).status).toBe(200)
    expect((await call('POST', '/checkout', ada.token, { plan: 'pro' })).status).toBe(409)
  })

  it('stops an account that starts too many', async () => {
    const { call, player } = await started()
    const ada = await player('ada')

    for (let i = 0; i < 10; i++)
      expect((await call('POST', '/checkout', ada.token, { plan: 'pro' })).status).toBe(200)
    expect(await call('POST', '/checkout', ada.token, { plan: 'pro' })).toMatchObject({
      status: 429,
      json: { code: 'tooMany' },
    })
  })

  it('says so when Stripe turns it down, without saying why to the player', async () => {
    const { call, player, stripe, logger } = await started()
    const ada = await player('ada')
    stripe.break()

    expect(await call('POST', '/checkout', ada.token, { plan: 'pro' })).toMatchObject({
      status: 502,
      json: { code: 'stripe' },
    })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failed, Stripe said'))
  })

  it('needs the game\'s address in production, and takes the request\'s in development', async () => {
    const dev = await started({ appUrl: '' })
    const ada = await dev.player('ada')
    await dev.call('POST', '/checkout', ada.token, { plan: 'pro' })
    expect(requestsTo(dev.stripe, 'POST', '/v1/checkout/sessions')[0].body.cancel_url).toBe(`${dev.origin}/?stripe=cancelled`)

    vi.stubEnv('NODE_ENV', 'production')
    const production = await started({ appUrl: '' })
    const bob = await production.player('bob')
    expect(await production.call('POST', '/checkout', bob.token, { plan: 'pro' })).toMatchObject({
      status: 503,
      json: { code: 'unavailable' },
    })
  })
})

describe('coming back from a checkout', () => {
  it('keeps the subscription the Checkout made, before any webhook', async () => {
    const { call, player, stripe, events, graphEvents } = await started()
    const ada = await player('ada')
    await call('POST', '/checkout', ada.token, { plan: 'pro' })
    stripe.pay('cs_test_1')

    const answer = await call('POST', '/checkout/complete', ada.token, { session: 'cs_test_1' })

    const expected: SubscriptionInfo = {
      id: 'sub_1',
      plan: 'pro',
      status: 'active',
      active: true,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: new Date(FEB * 1000).toISOString(),
    }
    expect(answer).toMatchObject({
      status: 200,
      json: {
        subscriptions: [expected],
      },
    })
    expect((await call('GET', '/subscriptions', ada.token)).json.subscriptions).toEqual([expected])
    expect(events).toEqual([
      { type: 'started', account: ada.id, subscription: expected },
    ])
    expect(graphEvents).toEqual([
      {
        event: 'started',
        payload: { player: ada.id, plan: 'pro', status: 'active' },
      },
    ])
  })

  it('says nothing of someone else\'s Checkout', async () => {
    const { call, player, stripe, api } = await started()
    const ada = await player('ada')
    const eve = await player('eve')
    await call('POST', '/checkout', ada.token, { plan: 'pro' })
    stripe.pay('cs_test_1')

    expect(await call('POST', '/checkout/complete', eve.token, { session: 'cs_test_1' })).toMatchObject({
      status: 404,
      json: { code: 'noCheckout' },
    })
    expect(await call('POST', '/checkout/complete', eve.token, { session: 'cs_test_9' })).toMatchObject({ status: 404 })
    expect(await call('POST', '/checkout/complete', eve.token, { session: '../v1/customers' })).toMatchObject({ status: 400 })
    expect(await api.isSubscribed(eve.id)).toBe(false)
    expect(await api.isSubscribed(ada.id)).toBe(false)
  })

  it('gives nothing for a Checkout that wasn\'t paid', async () => {
    const { call, player } = await started()
    const ada = await player('ada')
    await call('POST', '/checkout', ada.token, { plan: 'pro' })

    expect(await call('POST', '/checkout/complete', ada.token, { session: 'cs_test_1' })).toMatchObject({
      status: 200,
      json: { subscriptions: [] },
    })
  })
})

describe('webhooks', () => {
  it('only takes what is signed with the endpoint\'s secret', async () => {
    const { webhook, stripe, logger } = await started()

    expect(await webhook('customer.subscription.updated', { id: 'sub_1' }, { secret: 'whsec_other' })).toBe(400)
    expect(stripe.requests.filter(request => request.path.startsWith('/v1/subscriptions'))).toHaveLength(0)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a webhook was turned down: No signatures found'))
  })

  it('answers 503 while the server has no signing secret', async () => {
    const { webhook } = await started({ webhookSecret: null })

    expect(await webhook('customer.subscription.updated', { id: 'sub_1' })).toBe(503)
  })

  it('keeps the subscription of a Checkout the player never came back from', async () => {
    const { call, player, stripe, webhook, api } = await started()
    const ada = await player('ada')
    await call('POST', '/checkout', ada.token, { plan: 'pro' })
    const sub = stripe.pay('cs_test_1')

    expect(await webhook('checkout.session.completed', {
      id: 'cs_test_1',
      mode: 'subscription',
      subscription: sub.id,
      client_reference_id: ada.id,
    })).toBe(200)

    expect(await api.isSubscribed(ada.id, 'pro')).toBe(true)
    expect(await api.isSubscribed(ada.id, 'plus')).toBe(false)
  })

  it('keeps what Stripe says now, not what an event that came late says', async () => {
    const { player, stripe, webhook, api, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    const stale = { ...sub, status: 'past_due' }

    expect(await webhook('customer.subscription.updated', stale)).toBe(200)

    expect((await api.subscription(ada.id))?.status).toBe('active')
    expect(requestsTo(stripe, 'GET', '/v1/subscriptions/sub_1').length).toBeGreaterThan(1)
  })

  it('tells of a renewal: the payment, and the new period', async () => {
    const { player, webhook, events, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    events.length = 0
    sub.items.data[0].current_period_end = FEB + 28 * 24 * 60 * 60

    // Where the subscription of an invoice is since API version 2025-03-31
    await webhook('invoice.paid', {
      id: 'in_2',
      amount_paid: 499,
      currency: 'usd',
      parent: {
        subscription_details: { subscription: sub.id },
      },
    })

    expect(events.map(event => event.type)).toEqual(['updated', 'paid'])
    expect(events[1]).toMatchObject({
      account: ada.id,
      invoice: { id: 'in_2', amount: 499, currency: 'usd' },
      subscription: { plan: 'pro', active: true },
    })
  })

  it('handles an event Stripe sends twice once', async () => {
    const { player, webhook, events, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    events.length = 0
    const invoice = {
      id: 'in_1',
      amount_paid: 499,
      currency: 'usd',
      subscription: sub.id,
    }

    expect(await webhook('invoice.paid', invoice, { id: 'evt_same' })).toBe(200)
    expect(await webhook('invoice.paid', invoice, { id: 'evt_same' })).toBe(200)

    expect(events.map(event => event.type)).toEqual(['paid'])
  })

  it('answers 500 for one it couldn\'t handle, and handles it when Stripe sends it again', async () => {
    const { player, stripe, webhook, events, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    events.length = 0
    const invoice = {
      id: 'in_1',
      amount_paid: 499,
      currency: 'usd',
      subscription: sub.id,
    }

    stripe.break()
    expect(await webhook('invoice.paid', invoice, { id: 'evt_retry' })).toBe(500)
    stripe.break(false)
    expect(await webhook('invoice.paid', invoice, { id: 'evt_retry' })).toBe(200)

    expect(events.map(event => event.type)).toEqual(['paid'])
  })

  it('tells of a payment that failed, and ends the subscription when Stripe gives up', async () => {
    const { player, webhook, events, api, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    events.length = 0

    sub.status = 'past_due'
    await webhook('invoice.payment_failed', {
      id: 'in_2',
      amount_due: 499,
      currency: 'usd',
      subscription: sub.id,
    })
    expect(events.map(event => event.type)).toEqual(['ended', 'paymentFailed'])
    expect(await api.isSubscribed(ada.id)).toBe(false)

    sub.status = 'canceled'
    await webhook('customer.subscription.deleted', sub)
    expect((await api.subscriptions(ada.id))[0]).toMatchObject({ status: 'canceled', active: false })
    expect(events.map(event => event.type)).toEqual(['ended', 'paymentFailed'])
  })

  it('keeps a subscription whose payment failed active with "allowPastDue"', async () => {
    const { player, webhook, api, subscribed } = await started({
      options: { allowPastDue: true },
    })
    const ada = await player('ada')
    const sub = await subscribed(ada)

    sub.status = 'past_due'
    await webhook('customer.subscription.updated', sub)

    expect(await api.subscription(ada.id)).toMatchObject({ status: 'past_due', active: true })
  })

  it('takes what an event says of a subscription Stripe no longer has', async () => {
    const { player, stripe, webhook, api, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    stripe.subscriptions.clear()

    expect(await webhook('customer.subscription.deleted', { ...sub, status: 'canceled' })).toBe(200)

    expect(await api.isSubscribed(ada.id)).toBe(false)
  })

  it('reads a cancellation made in the customer portal, which sets a time to end at', async () => {
    const { player, webhook, api, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)

    sub.cancel_at = FEB
    await webhook('customer.subscription.updated', sub)

    expect(await api.subscription(ada.id)).toMatchObject({
      active: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date(FEB * 1000).toISOString(),
    })
  })

  it('leaves subscriptions of customers the game never had alone, and events it has no use for', async () => {
    const { stripe, webhook, events } = await started()
    stripe.subscriptions.set('sub_x', {
      id: 'sub_x',
      customer: 'cus_other',
      status: 'active',
      items: { data: [] },
    })

    expect(await webhook('customer.subscription.created', { id: 'sub_x' })).toBe(200)
    expect(await webhook('charge.succeeded', { id: 'ch_1' })).toBe(200)
    expect(await webhook('invoice.paid', { id: 'in_1', amount_paid: 100, currency: 'usd' })).toBe(200)

    expect(events).toEqual([])
  })
})

describe('cancelling', () => {
  it('ends the subscription with its period, and takes that back', async () => {
    const { call, player, stripe, events, subscribed } = await started()
    const ada = await player('ada')
    await subscribed(ada)
    events.length = 0

    const cancelled = await call('POST', '/cancel', ada.token, {})
    expect(cancelled).toMatchObject({
      status: 200,
      json: {
        subscriptions: [
          { active: true, cancelAtPeriodEnd: true },
        ],
      },
    })
    expect(requestsTo(stripe, 'POST', '/v1/subscriptions/sub_1')[0].body).toEqual({ cancel_at_period_end: 'true' })

    const resumed = await call('POST', '/resume', ada.token, {})
    expect(resumed.json.subscriptions[0]).toMatchObject({ active: true, cancelAtPeriodEnd: false })
    expect(events.map(event => event.type)).toEqual(['updated', 'updated'])
  })

  it('answers 404 for an account without a subscription', async () => {
    const { call, player } = await started()
    const ada = await player('ada')

    expect(await call('POST', '/cancel', ada.token, {})).toMatchObject({
      status: 404,
      json: { code: 'notSubscribed' },
    })
  })

  it('ends it right away for the game\'s own code', async () => {
    const { player, api, events, subscribed } = await started()
    const ada = await player('ada')
    await subscribed(ada)

    expect(await api.cancel(ada.id, { now: true })).toMatchObject([
      { status: 'canceled', active: false },
    ])
    expect(events.at(-1)?.type).toBe('ended')
    await expect(api.cancel(ada.id)).rejects.toMatchObject({ status: 404 })
  })
})

describe('the customer portal', () => {
  it('opens for an account that is a customer, and comes back to the game', async () => {
    const { call, player, subscribed } = await started()
    const ada = await player('ada')
    expect(await call('POST', '/portal', ada.token, {})).toMatchObject({
      status: 404,
      json: { code: 'noCustomer' },
    })

    await subscribed(ada)
    const answer = await call('POST', '/portal', ada.token, { returnTo: '/account' })

    expect(answer.status).toBe(200)
    expect(new URL(answer.json.url).searchParams.get('return')).toBe('https://game.test/account?stripe=portal')
  })
})

describe('the game', () => {
  it('sends a player\'s game what it has when it connects and when that changes', async () => {
    const { player, connect, webhook, api, subscribed } = await started()
    const ada = await player('ada')
    const channel = connect(ada.id)
    await vi.waitFor(() => expect(channel.emit).toHaveBeenCalledWith(SUBSCRIPTIONS_MESSAGE, { subscriptions: [] }, { reliable: true }))
    expect(api.has(ada.id)).toBe(false)

    const sub = await subscribed(ada)
    expect(channel.emit).toHaveBeenLastCalledWith(SUBSCRIPTIONS_MESSAGE, {
      subscriptions: [
        expect.objectContaining({ id: 'sub_1', active: true }),
      ],
      event: { type: 'started', id: 'sub_1', plan: 'pro' },
    }, { reliable: true })
    expect(api.has(ada.id)).toBe(true)
    expect(api.has(ada.id, 'plus')).toBe(false)

    sub.status = 'canceled'
    await webhook('customer.subscription.deleted', sub)
    expect(channel.emit.mock.lastCall?.[1]).toMatchObject({
      event: { type: 'ended' },
    })
    expect(api.has(ada.id)).toBe(false)
  })

  it('forgets a player\'s game that left', async () => {
    const { player, connect, ctx, subscribed, api } = await started()
    const ada = await player('ada')
    const channel = connect(ada.id)
    await vi.waitFor(() => expect(channel.emit).toHaveBeenCalled())

    plugin.onDisconnect(channel as never, ctx)
    await subscribed(ada)

    // What it has and what it bought, as it connected
    expect(channel.emit).toHaveBeenCalledTimes(2)
    expect(api.has(ada.id)).toBe(false)
    expect(await api.isSubscribed(ada.id)).toBe(true)
  })

  it('reads an account\'s subscriptions from Stripe again when asked', async () => {
    const { player, stripe, api, subscribed } = await started()
    const ada = await player('ada')
    const sub = await subscribed(ada)
    // Changed in Stripe's dashboard while no webhook reached the server
    sub.status = 'canceled'

    expect(await api.sync(ada.id)).toMatchObject([
      { id: 'sub_1', status: 'canceled' },
    ])
    expect(await api.sync('nobody')).toEqual([])
    expect(requestsTo(stripe, 'GET', '/v1/subscriptions')).toHaveLength(1)
  })

  it('forgets an account', async () => {
    const { player, api, subscribed, call } = await started()
    const ada = await player('ada')
    await subscribed(ada)

    await api.forget(ada.id)

    expect(await api.subscriptions(ada.id)).toEqual([])
    expect((await call('POST', '/portal', ada.token, {})).status).toBe(404)
  })
})

describe('a server that isn\'t set up', () => {
  it('turns everyone away without a secret key, and says what is missing', async () => {
    const { call, player, api, logger } = await started({ secretKey: null })
    const ada = await player('ada')

    expect(api.running).toBe(false)
    expect(api.client).toBeUndefined()
    expect(await call('POST', '/checkout', ada.token, { plan: 'pro' })).toMatchObject({
      status: 503,
      json: { code: 'unavailable' },
    })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('MAVONENGINE_STRIPE_SECRET_KEY'))
  })

  it('stays off with a secret in its options', async () => {
    const { call, player, api } = await started({
      options: { secretKey: SECRET_KEY },
    })
    const ada = await player('ada')

    expect(api.running).toBe(false)
    expect((await call('POST', '/checkout', ada.token, { plan: 'pro' })).status).toBe(503)
  })

  it('runs with everything it needs', async () => {
    const { api, logger } = await started()

    expect(api.running).toBe(true)
    expect(api.plans().map(plan => plan.id)).toEqual(['pro', 'plus'])
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('https://game.test/api/stripe/webhook'))
  })
})

describe('plans made in Stripe', () => {
  it('makes a product with a recurring price, which players subscribe to right away', async () => {
    const { api, call, player, stripe, subscribed } = await started()

    const plan = await api.createPlan({
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'EUR',
      interval: 'year',
      trialDays: 14,
    })

    expect(plan).toEqual({
      id: 'gold',
      name: 'Gold',
      price: 'price_made_1',
      trialDays: 14,
    })
    expect(requestsTo(stripe, 'POST', '/v1/prices')[0].body).toEqual({
      currency: 'eur',
      unit_amount: '999',
      recurring: { interval: 'year', interval_count: '1' },
      product_data: {
        name: 'Gold',
        metadata: { mavonengine_plan: 'gold' },
      },
      metadata: { mavonengine_plan: 'gold', mavonengine_trial_days: '14' },
    })
    expect((await call('GET', '/plans')).json.plans.at(-1)).toEqual({
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'eur',
      interval: 'year',
      intervalCount: 1,
      trialDays: 14,
    })

    const ada = await player('ada')
    await subscribed(ada, 'gold')
    expect(stripe.sessions.get('cs_test_1')!.line_items![0]!.price).toBe('price_made_1')
    expect(await api.isSubscribed(ada.id, 'gold')).toBe(true)
  })

  it('finds the plans Stripe has, with those of the options winning', async () => {
    const first = await started()
    await first.api.createPlan({
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'usd',
    })
    await first.api.createPlan({
      id: 'silver',
      name: 'Silver',
      amount: 499,
      currency: 'usd',
    })
    first.stripe.prices.get('price_made_1')!.metadata.mavonengine_plan = 'pro'

    expect((await first.api.refreshPlans()).map(plan => [plan.id, plan.price])).toEqual([
      ['pro', 'price_pro'],
      ['plus', 'price_plus'],
      ['silver', 'price_made_2'],
    ])
  })

  it('turns down a plan that can\'t be made', async () => {
    const { api, stripe } = await started()
    const gold = {
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'usd',
    }

    await expect(api.createPlan({ ...gold, id: 'pro' })).rejects.toThrow('already')
    await expect(api.createPlan({ ...gold, id: 'Gold!' })).rejects.toBeInstanceOf(PlanError)
    await expect(api.createPlan({ ...gold, amount: 9.99 })).rejects.toThrow('whole number')
    await expect(api.createPlan({ ...gold, currency: 'dollars' })).rejects.toThrow('three letters')
    await expect(api.createPlan({ ...gold, amount: 520, currency: 'isk' })).rejects.toThrow('5 ISK is the amount 500')
    await expect(api.createPlan({ ...gold, amount: 999, currency: 'ugx' })).rejects.toThrow('hundredths')
    await expect(api.createPlan({ ...gold, name: ' ' })).rejects.toThrow('name')
    expect(requestsTo(stripe, 'POST', '/v1/prices')).toHaveLength(0)
  })

  it('takes a plan off sale, leaving who is subscribed as they are', async () => {
    const { api, call, player, subscribed, webhook } = await started()
    await api.createPlan({
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'usd',
    })
    const ada = await player('ada')
    const sub = await subscribed(ada, 'gold')

    await api.archivePlan('gold')

    expect(api.plans().map(plan => plan.id)).toEqual(['pro', 'plus'])
    const bob = await player('bob')
    expect((await call('POST', '/checkout', bob.token, { plan: 'gold' })).status).toBe(404)
    // Still known as gold when Stripe tells of it again
    await webhook('customer.subscription.updated', sub)
    expect(await api.isSubscribed(ada.id, 'gold')).toBe(true)
    await expect(api.archivePlan('pro')).rejects.toThrow('mavonengine.json')
    await expect(api.archivePlan('nope')).rejects.toThrow('no plan')
  })

  it('hands the game Stripe\'s SDK for everything else', async () => {
    const { api, stripe } = await started()

    const customer = await api.client!.customers.create({ name: 'Made by the game' })

    expect(customer.id).toBe('cus_1')
    expect(stripe.customers.get('cus_1')).toMatchObject({ name: 'Made by the game' })
  })
})

describe('the admin panel', () => {
  it('is behind the panel\'s login', async () => {
    const { origin } = await started()

    expect((await fetch(`${origin}/admin/stripe/`)).status).toBe(401)
    expect((await fetch(`${origin}/admin/stripe/actions/plans`, { method: 'POST' })).status).toBe(401)
  })

  it('lists every subscription with its account, and what is wrong with the setup', async () => {
    const { page, player, subscribed } = await started({ webhookSecret: null })
    const ada = await player('ada')
    await subscribed(ada)

    const { status, html } = await page('')

    expect(status).toBe(200)
    expect(html).toContain('ada')
    expect(html).toContain(ada.id)
    expect(html).toContain('https://dashboard.stripe.com/test/subscriptions/sub_1')
    expect(html).toContain('>active</span>')
    expect(html).toContain('Renews')
    expect(html).toContain('no signing secret for webhooks')
    expect(html).toContain('actions/subscriptions/sub_1/cancel')
  })

  it('shows only the subscriptions that run when asked', async () => {
    const { page, player, subscribed, api } = await started()
    const ada = await player('ada')
    await subscribed(ada)
    await api.cancel(ada.id, { now: true })

    expect((await page('')).html).toContain('sub_1')
    expect((await page('?show=live')).html).toContain('No subscription is running.')
  })

  it('cancels and resumes a subscription with its buttons', async () => {
    const { press, page, player, subscribed, api, events } = await started()
    const ada = await player('ada')
    await subscribed(ada)

    const cancelled = await press('subscriptions/sub_1/cancel', { back: '/admin/stripe/?show=live' })
    expect(cancelled).toEqual({ status: 303, location: '/admin/stripe/?show=live&notice=cancelled' })
    expect(await api.subscription(ada.id)).toMatchObject({ active: true, cancelAtPeriodEnd: true })
    const html = (await page('?notice=cancelled')).html
    expect(html).toContain('ends when the period')
    expect(html).toContain('Ends')
    expect(html).toContain('actions/subscriptions/sub_1/resume')

    expect((await press('subscriptions/sub_1/resume')).location).toBe('/admin/stripe/?notice=resumed')
    expect((await api.subscription(ada.id))?.cancelAtPeriodEnd).toBe(false)
    expect(events.map(event => event.type)).toEqual(['started', 'updated', 'updated'])
  })

  it('only takes its buttons from the panel itself, and only goes back to its own pages', async () => {
    const { press, player, subscribed, api } = await started()
    const ada = await player('ada')
    await subscribed(ada)

    expect((await press('subscriptions/sub_1/cancel', {}, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await api.subscription(ada.id))?.cancelAtPeriodEnd).toBe(false)

    expect((await press('subscriptions/sub_1/cancel', { back: 'https://evil.example/' })).location).toBe('/admin/stripe/?notice=cancelled')
    expect((await press('subscriptions/sub_9/cancel')).location).toBe('/admin/stripe/?notice=missing')
    expect((await press('subscriptions/sub_1/refund')).location).toBe('/admin/stripe/?notice=missing')
  })

  it('lists the payments as Stripe has them, with the game\'s accounts', async () => {
    const { page, player, subscribed, stripe } = await started()
    const ada = await player('ada')
    await subscribed(ada)
    stripe.invoices.push({
      id: 'in_1',
      number: 'ABC-0001',
      created: JAN,
      customer: 'cus_1',
      status: 'paid',
      amount_paid: 499,
      total: 499,
      currency: 'usd',
      billing_reason: 'subscription_cycle',
      hosted_invoice_url: 'https://invoice.stripe.test/in_1',
    }, {
      id: 'in_2',
      number: null,
      created: JAN,
      customer: 'cus_elsewhere',
      customer_email: '<b>someone@example.com</b>',
      status: 'open',
      amount_paid: 0,
      total: 1200,
      currency: 'eur',
      billing_reason: 'manual',
    })

    const { status, html } = await page('payments/')

    expect(status).toBe(200)
    expect(html).toContain('$4.99')
    expect(html).toContain('Renewal')
    expect(html).toContain(ada.id)
    expect(html).toContain('ABC-0001')
    expect(html).toContain('https://invoice.stripe.test/in_1')
    expect(html).toContain('€12.00')
    expect(html).toContain('&lt;b&gt;someone@example.com&lt;/b&gt;')
    expect(html).not.toContain('<b>someone')
  })

  it('pages through the payments', async () => {
    const { page, stripe } = await started()
    for (let i = 1; i <= 30; i++) {
      stripe.invoices.push({
        id: `in_${i}`,
        number: `N-${i}`,
        created: JAN,
        customer: 'cus_x',
        status: 'paid',
        amount_paid: 100,
        total: 100,
        currency: 'usd',
        billing_reason: 'manual',
      })
    }

    const first = (await page('payments/')).html
    expect(first).toContain('N-25<')
    expect(first).not.toContain('N-26<')
    expect(first).toContain('/admin/stripe/payments/?after=in_25')

    const second = (await page('payments/?after=in_25')).html
    expect(second).toContain('N-30<')
    expect(second).toContain('← Newest')
    expect(second).not.toContain('Older →')
  })

  it('says so when Stripe can\'t be asked for the payments', async () => {
    const { page, stripe } = await started()
    stripe.break()

    const { status, html } = await page('payments/')

    expect(status).toBe(200)
    expect(html).toContain('Stripe could not be asked for the payments')
  })

  it('makes a plan with its form, and takes it off sale again', async () => {
    const { press, page, api, stripe } = await started()

    const made = await press('plans', {
      id: 'gold',
      name: 'Gold <3',
      amount: '9.99',
      currency: 'USD',
      interval: 'year',
      trialDays: '7',
    })
    expect(made).toEqual({ status: 303, location: '/admin/stripe/plans/?notice=plan-made' })
    expect(api.plans().at(-1)).toEqual({
      id: 'gold',
      name: 'Gold <3',
      price: 'price_made_1',
      trialDays: 7,
    })
    expect(requestsTo(stripe, 'POST', '/v1/prices')[0].body).toMatchObject({
      unit_amount: '999',
      currency: 'usd',
      recurring: { interval: 'year' },
    })

    const html = (await page('plans/')).html
    expect(html).toContain('Gold &lt;3')
    expect(html).toContain('$9.99 every year')
    expect(html).toContain('7 days')
    expect(html).toContain('actions/plans/gold/archive')
    expect(html).not.toContain('actions/plans/pro/archive')

    expect((await press('plans/gold/archive')).location).toBe('/admin/stripe/plans/?notice=plan-archived')
    expect(api.plans().map(plan => plan.id)).toEqual(['pro', 'plus'])
  })

  it('says what is wrong with a plan that can\'t be made', async () => {
    const { press, page } = await started()

    const taken = await press('plans', {
      id: 'pro',
      name: 'Pro',
      amount: '5',
      currency: 'usd',
    })
    expect(new URL(taken.location, 'http://panel').searchParams.get('message')).toContain('already')
    expect((await page(`plans/${new URL(taken.location, 'http://panel').search}`)).html).toContain('There is a plan &quot;pro&quot; already')

    const odd = await press('plans', {
      id: 'gold',
      name: 'Gold',
      amount: 'free',
      currency: 'usd',
    })
    expect(new URL(odd.location, 'http://panel').searchParams.get('message')).toContain('4.99')
  })

  it('reads a price the way its currency writes it', () => {
    const form = {
      id: 'gold',
      name: 'Gold',
      currency: 'usd',
      interval: 'month',
    }

    expect(planFromForm({ ...form, amount: '4.99' })).toMatchObject({ amount: 499, currency: 'usd', interval: 'month' })
    expect(planFromForm({ ...form, amount: '5' }).amount).toBe(500)
    expect(planFromForm({ ...form, amount: '500', currency: 'JPY' })).toMatchObject({ amount: 500, currency: 'jpy' })
    expect(() => planFromForm({ ...form, amount: '4.999' })).toThrow('at most 2 digits')
    expect(() => planFromForm({ ...form, amount: '500.5', currency: 'jpy' })).toThrow('at most 0 digits')
    // Stripe takes 500 ISK as 50000
    expect(planFromForm({ ...form, amount: '500', currency: 'isk' }).amount).toBe(50000)
    expect(() => planFromForm({ ...form, amount: '500.50', currency: 'ISK' })).toThrow('no digits after the point')
    expect(planFromForm({ ...form, amount: '5', interval: 'fortnight' }).interval).toBe('month')
  })

  it('says what is missing on a server that isn\'t set up', async () => {
    const { page, press } = await started({ secretKey: null })

    expect((await page('')).html).toContain('no secret key')
    expect((await page('payments/')).html).toContain('no secret key')
    expect((await press('plans', {
      id: 'gold',
      name: 'Gold',
      amount: '5',
      currency: 'usd',
    })).location).toBe('/admin/stripe/plans/?notice=unavailable')
  })
})

describe('buying once', () => {
  it('lists what there is to buy, with what Stripe says it costs', async () => {
    const { call } = await started()

    expect((await call('GET', '/products')).json).toEqual({
      products: [
        {
          id: 'gems',
          name: '500 gems',
          amount: 499,
          currency: 'usd',
        },
        {
          id: 'skin',
          name: 'Gold skin',
          amount: 499,
          currency: 'usd',
          once: true,
        },
      ],
    })
  })

  it('reads the products of the options', () => {
    const { options, problems } = parseOptions({
      products: {
        'gems': 'price_1',
        'skin': { price: 'price_2', name: 'Skin', once: true },
        'off': false,
        'Bad!': 'price_3',
        'odd': { price: 'prod_1' },
      },
    }, {})

    expect([
      ...options.products.values(),
    ]).toEqual([
      { id: 'gems', name: 'gems', price: 'price_1' },
      {
        id: 'skin',
        name: 'Skin',
        price: 'price_2',
        once: true,
      },
    ])
    expect(problems).toHaveLength(2)
  })

  it('starts a Checkout that is paid once, for the account that asks', async () => {
    const { call, player, stripe } = await started()
    const ada = await player('ada')

    const res = await call('POST', '/buy', ada.token, { product: 'gems', quantity: 3, returnTo: '/shop' })

    expect(res.status).toBe(200)
    expect(res.json.url).toBe('https://checkout.stripe.test/cs_test_1')
    const metadata = {
      account: ada.id,
      product: 'gems',
      price: 'price_gems',
      quantity: '3',
    }
    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')[0].body).toEqual({
      mode: 'payment',
      customer: 'cus_1',
      client_reference_id: ada.id,
      line_items: [
        { price: 'price_gems', quantity: '3' },
      ],
      success_url: 'https://game.test/shop?stripe=success&stripe_session={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://game.test/shop?stripe=cancelled',
      metadata,
      payment_intent_data: { metadata },
    })
  })

  it('turns down what can\'t be bought', async () => {
    const { call, player, stripe, origin } = await started()
    const ada = await player('ada')
    const guest = await (await fetch(`${origin}/api/auth/guest`, { method: 'POST' })).json() as { token: string }

    expect(await call('POST', '/buy', undefined, { product: 'gems' })).toMatchObject({ status: 401 })
    expect(await call('POST', '/buy', guest.token, { product: 'gems' })).toMatchObject({
      status: 403,
      json: { code: 'guest' },
    })
    expect(await call('POST', '/buy', ada.token, { product: 'nope' })).toMatchObject({
      status: 404,
      json: { code: 'unknownProduct' },
    })
    expect(await call('POST', '/buy', ada.token, { product: 'pro' })).toMatchObject({ status: 404 })
    for (const quantity of [0, 100, 1.5, '2']) {
      expect(await call('POST', '/buy', ada.token, { product: 'gems', quantity })).toMatchObject({
        status: 400,
        json: { code: 'invalid' },
      })
    }
    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')).toHaveLength(0)
  })

  it('keeps the order once, however often it is told of, and tells the game', async () => {
    const { call, player, stripe, api, events, graphEvents, connect, webhook } = await started()
    const ada = await player('ada')
    const channel = connect(ada.id)
    const checkout = await call('POST', '/buy', ada.token, { product: 'gems', quantity: 2 })
    const id = new URL(checkout.json.url).pathname.slice(1)
    const session = stripe.payOnce(id)

    const back = await call('POST', '/checkout/complete', ada.token, { session: id })
    expect(await webhook('checkout.session.completed', session)).toBe(200)
    await call('POST', '/checkout/complete', ada.token, { session: id })

    const order = {
      id,
      product: 'gems',
      quantity: 2,
      amount: 998,
      currency: 'usd',
      status: 'paid',
      createdAt: expect.any(String),
    }
    expect(back.json).toEqual({
      subscriptions: [],
      orders: [order],
      order,
    })
    expect(await api.orders(ada.id)).toEqual([order])
    expect(await api.boughtCount(ada.id, 'gems')).toBe(2)
    expect(await api.hasBought(ada.id, 'gems')).toBe(true)
    expect(await api.hasBought(ada.id, 'skin')).toBe(false)
    expect(api.owns(ada.id, 'gems')).toBe(true)
    expect(events).toEqual([
      { type: 'purchased', account: ada.id, order },
    ])
    expect(graphEvents).toEqual([
      {
        event: 'purchased',
        payload: { player: ada.id, product: 'gems', quantity: 2 },
      },
    ])
    expect(channel.emit).toHaveBeenLastCalledWith(ORDERS_MESSAGE, {
      orders: [order],
      event: {
        type: 'purchased',
        id,
        product: 'gems',
        quantity: 2,
      },
    }, { reliable: true })
    expect((await call('GET', '/orders', ada.token)).json).toEqual({
      orders: [order],
    })
    expect((await call('GET', '/me', ada.token)).json).toEqual({
      subscriptions: [],
      orders: [order],
    })
    expect((await call('GET', '/orders')).status).toBe(401)
  })

  it('keeps the order from the webhook alone, for a player who never came back', async () => {
    const { call, player, stripe, api, webhook } = await started()
    const ada = await player('ada')
    const checkout = await call('POST', '/buy', ada.token, { product: 'gems' })
    const id = new URL(checkout.json.url).pathname.slice(1)

    // A payment that takes days: the Checkout is complete before it is paid
    await webhook('checkout.session.completed', stripe.payOnce(id, { paid: false }))
    expect(await api.orders(ada.id)).toEqual([])
    expect((await call('POST', '/checkout/complete', ada.token, { session: id })).json.order).toBeUndefined()

    await webhook('checkout.session.async_payment_succeeded', stripe.payOnce(id))
    expect(await api.boughtCount(ada.id, 'gems')).toBe(1)
  })

  it('says nothing of someone else\'s Checkout', async () => {
    const { call, player, stripe, api } = await started()
    const ada = await player('ada')
    const bob = await player('bob')
    const checkout = await call('POST', '/buy', ada.token, { product: 'gems' })
    const id = new URL(checkout.json.url).pathname.slice(1)
    stripe.payOnce(id)

    expect(await call('POST', '/checkout/complete', bob.token, { session: id })).toMatchObject({
      status: 404,
      json: { code: 'noCheckout' },
    })
    expect(await api.orders(bob.id)).toEqual([])
    expect(await api.orders(ada.id)).toEqual([])
  })

  it('sells a product that is bought once a single time per account', async () => {
    const { call, player, bought, stripe, api } = await started()
    const ada = await player('ada')
    const bob = await player('bob')

    await bought(ada, 'skin', 5)

    // One, whatever was asked for
    expect(requestsTo(stripe, 'POST', '/v1/checkout/sessions')[0]!.body.line_items![0]!.quantity).toBe('1')
    expect(await api.boughtCount(ada.id, 'skin')).toBe(1)
    expect(await call('POST', '/buy', ada.token, { product: 'skin' })).toMatchObject({
      status: 409,
      json: { code: 'alreadyBought' },
    })
    expect((await call('POST', '/buy', bob.token, { product: 'skin' })).status).toBe(200)
    // What is bought again and again is
    await bought(ada, 'gems')
    await bought(ada, 'gems', 4)
    expect(await api.boughtCount(ada.id, 'gems')).toBe(5)
  })

  it('takes back an order that was paid back in full', async () => {
    const { call, player, bought, api, events, webhook, connect } = await started()
    const ada = await player('ada')
    const id = await bought(ada, 'skin')
    const channel = connect(ada.id)

    // Part of it paid back changes nothing
    await webhook('charge.refunded', {
      id: 'ch_1',
      payment_intent: `pi_${id}`,
      refunded: false,
      amount_refunded: 100,
    })
    expect(await api.hasBought(ada.id, 'skin')).toBe(true)

    await webhook('charge.refunded', { id: 'ch_1', payment_intent: `pi_${id}`, refunded: true })
    await webhook('charge.refunded', { id: 'ch_1', payment_intent: `pi_${id}`, refunded: true })
    await webhook('charge.refunded', { id: 'ch_2', payment_intent: 'pi_of_something_else', refunded: true })

    expect(await api.hasBought(ada.id, 'skin')).toBe(false)
    expect(api.owns(ada.id, 'skin')).toBe(false)
    expect((await api.orders(ada.id))[0].status).toBe('refunded')
    expect(events.map(event => event.type)).toEqual(['purchased', 'refunded'])
    expect(channel.emit).toHaveBeenLastCalledWith(ORDERS_MESSAGE, expect.objectContaining({
      event: {
        type: 'refunded',
        id,
        product: 'skin',
        quantity: 1,
      },
    }), { reliable: true })
    // And it can be bought again
    expect((await call('POST', '/buy', ada.token, { product: 'skin' })).status).toBe(200)
  })

  it('forgets an account\'s orders with the rest of it', async () => {
    const { player, bought, api } = await started()
    const ada = await player('ada')
    await bought(ada)

    await api.forget(ada.id)

    expect(await api.orders(ada.id)).toEqual([])
  })

  it('makes a product in Stripe, finds those Stripe has, and takes one off sale', async () => {
    const { api, call, player, bought, stripe } = await started()

    const made = await api.createProduct({
      id: 'sword',
      name: 'Sword',
      amount: 250,
      currency: 'EUR',
      once: true,
    })

    expect(made).toEqual({
      id: 'sword',
      name: 'Sword',
      price: 'price_made_1',
      once: true,
    })
    expect(requestsTo(stripe, 'POST', '/v1/prices')[0].body).toEqual({
      currency: 'eur',
      unit_amount: '250',
      product_data: {
        name: 'Sword',
        metadata: { mavonengine_product: 'sword' },
      },
      metadata: { mavonengine_product: 'sword', mavonengine_once: 'true' },
    })
    expect(api.products().map(product => product.id)).toEqual(['gems', 'skin', 'sword'])
    // A product is no plan, and a plan no product
    expect(api.plans().map(plan => plan.id)).toEqual(['pro', 'plus'])
    await api.createPlan({
      id: 'gold',
      name: 'Gold',
      amount: 999,
      currency: 'usd',
    })
    expect(api.products().map(product => product.id)).toEqual(['gems', 'skin', 'sword'])

    const ada = await player('ada')
    await bought(ada, 'sword')
    expect(stripe.sessions.get('cs_test_1')!.line_items![0]!.price).toBe('price_made_1')

    await expect(api.createProduct({
      id: 'gems',
      name: 'Gems',
      amount: 100,
      currency: 'usd',
    })).rejects.toThrow('already')
    await expect(api.createProduct({
      id: 'axe',
      name: 'Axe',
      amount: 0,
      currency: 'usd',
    })).rejects.toBeInstanceOf(PlanError)
    await expect(api.archiveProduct('gems')).rejects.toThrow('mavonengine.json')
    await expect(api.archiveProduct('nope')).rejects.toThrow('no product')

    await api.archiveProduct('sword')
    expect(api.products().map(product => product.id)).toEqual(['gems', 'skin'])
    expect((await call('POST', '/buy', ada.token, { product: 'sword' })).status).toBe(404)
    // What was bought stays bought
    expect(await api.hasBought(ada.id, 'sword')).toBe(true)
  })
})

describe('orders and products in the admin panel', () => {
  it('lists what was bought, with the account and the payment', async () => {
    const { page, player, bought, webhook } = await started()
    const ada = await player('ada')
    const first = await bought(ada, 'gems', 2)
    const second = await bought(ada, 'skin')
    await webhook('charge.refunded', { id: 'ch_1', payment_intent: `pi_${second}`, refunded: true })

    const { status, html } = await page('orders/')

    expect(status).toBe(200)
    expect(html).toContain('500 gems')
    expect(html).toContain('$9.98')
    expect(html).toContain(ada.id)
    expect(html).toContain(`https://dashboard.stripe.com/test/payments/pi_${first}`)
    expect(html).toContain('>paid</span>')
    expect(html).toContain('>refunded</span>')
    expect(html).toContain('1–2 of 2')
    expect((await (await started()).page('orders/')).html).toContain('Nobody bought anything yet.')
  })

  it('makes a product with its form, and takes it off sale again', async () => {
    const { press, page, api } = await started()

    const made = await press('products', {
      id: 'sword',
      name: 'Sword <3',
      amount: '2.50',
      currency: 'USD',
      once: '1',
    })
    expect(made).toEqual({ status: 303, location: '/admin/stripe/products/?notice=product-made' })
    expect(api.products().at(-1)).toEqual({
      id: 'sword',
      name: 'Sword <3',
      price: 'price_made_1',
      once: true,
    })

    const html = (await page('products/')).html
    expect(html).toContain('Sword &lt;3')
    expect(html).toContain('$2.50')
    expect(html).toContain('Once per account')
    expect(html).toContain('actions/products/sword/archive')
    expect(html).not.toContain('actions/products/gems/archive')

    expect((await press('products/sword/archive')).location).toBe('/admin/stripe/products/?notice=product-archived')
    expect(api.products().map(product => product.id)).toEqual(['gems', 'skin'])

    const taken = await press('products', {
      id: 'gems',
      name: 'Gems',
      amount: '5',
      currency: 'usd',
    })
    expect(new URL(taken.location, 'http://panel').searchParams.get('message')).toContain('already')
  })

  it('reads the product form', () => {
    const form = {
      id: 'sword',
      name: 'Sword',
      currency: 'usd',
      amount: '2.5',
    }

    expect(productFromForm(form)).toEqual({
      id: 'sword',
      name: 'Sword',
      amount: 250,
      currency: 'usd',
    })
    expect(productFromForm({ ...form, once: '1' }).once).toBe(true)
    expect(() => productFromForm({ ...form, id: 'Sword' })).toThrow('product')
  })
})
