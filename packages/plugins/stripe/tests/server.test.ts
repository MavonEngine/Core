import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { AddressInfo } from 'node:net'
import type { StripeServerEvent, SubscriptionInfo } from '../src/server'
import authPlugin from '@mavonengine/auth/server'
import { identityOf } from '@mavonengine/core/Networking/identity'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { parseOptions, signWebhook, SUBSCRIPTIONS_MESSAGE } from '../src/server'
import { memoryDb } from './memoryDb'

const AUTH = '@mavonengine/auth'
const STRIPE = '@mavonengine/stripe'
const SECRET_KEY = 'sk_test_abc123'
const WEBHOOK_SECRET = 'whsec_test'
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

type Sub = Record<string, any>

/** A stand-in for Stripe's API: customers, Checkouts and subscriptions the test puts there */
async function fakeStripe() {
  const app = express()
  const requests: { method: string, path: string, body: Record<string, any>, auth?: string }[] = []
  const customers = new Map<string, Record<string, any>>()
  const sessions = new Map<string, Record<string, any>>()
  const subscriptions = new Map<string, Sub>()
  let broken = false

  app.use(express.urlencoded({ extended: true }))
  app.use((req, res, next) => {
    requests.push({
      method: req.method,
      path: req.path,
      body: req.body ?? {},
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

  app.get('/v1/prices/:id', (req, res) => {
    res.json({
      id: req.params.id,
      unit_amount: 499,
      currency: 'usd',
      recurring: { interval: 'month', interval_count: 1 },
    })
  })
  app.post('/v1/customers', (req, res) => {
    const customer = { id: `cus_${customers.size + 1}`, ...req.body }
    customers.set(customer.id, customer)
    res.json(customer)
  })
  app.post('/v1/checkout/sessions', (req, res) => {
    if (!customers.has(req.body.customer)) {
      missing(res, 'customer')
      return
    }
    const session = {
      id: `cs_test_${sessions.size + 1}`,
      status: 'open',
      ...req.body,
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
    res.json({ id: 'bps_1', url: `https://billing.stripe.test/${req.body.customer}?return=${encodeURIComponent(req.body.return_url)}` })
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
    const sub = subscriptions.get(req.params.id)
    if (!sub) {
      missing(res, 'subscription')
      return
    }
    sub.cancel_at_period_end = req.body.cancel_at_period_end === 'true'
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
    break: (now = true) => {
      broken = now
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
              price: { id: session.line_items[0].price },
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

  const graphEvents: { event: string, payload: unknown }[] = []
  const ctx = {
    package: STRIPE,
    options: {
      apiUrl: stripe.url,
      plans: {
        pro: { price: 'price_pro', name: 'Pro' },
        plus: { price: 'price_plus', name: 'Plus', trialDays: 7 },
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
    triggerGraphEvent: (event: string, payload: unknown) => void graphEvents.push({ event, payload }),
    plugin: (pkg: string) => pkg === AUTH
      ? auth
      : undefined,
  } as unknown as ServerPluginContext
  const api = plugin.api(ctx)
  plugin.setup(ctx)
  const events: StripeServerEvent[] = []
  api.on(event => void events.push(event))

  const app = express()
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
    return { status: res.status, json: await res.json() as Record<string, any> }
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

  /** A game of the account that is connected. Its `emit` is what the server sent it */
  function connect(account: string) {
    const channel = {
      userData: { id: account },
      emit: vi.fn(),
    }
    plugin.onConnection(channel as any, undefined, ctx)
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
    connect,
    origin,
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
    expect(stripe.sessions.get('cs_test_1')!.subscription_data.trial_period_days).toBe('7')
    expect((await api.subscription(ada.id))?.status).toBe('trialing')

    await api.cancel(ada.id, { now: true })
    await call('POST', '/checkout', ada.token, { plan: 'plus' })
    expect(stripe.sessions.get('cs_test_2')!.subscription_data.trial_period_days).toBeUndefined()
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
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Stripe answered 500'))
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
    expect(stripe.requests).toHaveLength(0)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('signature is wrong'))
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

    plugin.onDisconnect(channel as any, ctx)
    await subscribed(ada)

    expect(channel.emit).toHaveBeenCalledTimes(1)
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
