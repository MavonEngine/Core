// @vitest-environment jsdom

import type { Mock } from 'vitest'
import type { OrderInfo, SubscriptionInfo } from '../src/client'
import { AUTH_EVENT, STORAGE_KEY } from '@mavonengine/auth/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, { bought, buyUrl, cancel, checkoutUrl, completeCheckout, current, currentOrders, hasBought, isLoaded, isSubscribed, onChange, onOrders, orders, ORDERS_CHANGE_EVENT, ORDERS_MESSAGE, plans, portalUrl, products, StripeError, subscriptions, SUBSCRIPTIONS_CHANGE_EVENT, SUBSCRIPTIONS_MESSAGE } from '../src/client'

const session = {
  token: 'tok-1',
  account: { id: 'acc-1', name: 'Ada' },
  expiresAt: '2027-01-15T00:00:00.000Z',
}
const pro: SubscriptionInfo = {
  id: 'sub_1',
  plan: 'pro',
  status: 'active',
  active: true,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: '2027-02-15T00:00:00.000Z',
}
const gems: OrderInfo = {
  id: 'cs_test_1',
  product: 'gems',
  quantity: 2,
  amount: 998,
  currency: 'usd',
  status: 'paid',
  createdAt: '2027-01-15T00:00:00.000Z',
}

let fetchMock: Mock<(url: string, init: { headers: Record<string, string>, body: string }) => Promise<Response>>

function answer(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce(Response.json(body, { status }))
}

function logIn() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
}

function setup(ctx: Record<string, unknown> = {}) {
  plugin.setup({ options: {}, ...ctx } as never)
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/')
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('stripe client', () => {
  it('lists the plans', async () => {
    setup()
    answer(200, {
      plans: [
        {
          id: 'pro',
          name: 'Pro',
          amount: 499,
          currency: 'usd',
          interval: 'month',
          intervalCount: 1,
        },
      ],
    })

    expect(await plans()).toEqual([
      {
        id: 'pro',
        name: 'Pro',
        amount: 499,
        currency: 'usd',
        interval: 'month',
        intervalCount: 1,
      },
    ])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/plans')
  })

  it('starts a checkout that comes back to this page, as the account that is logged in', async () => {
    logIn()
    answer(200, { subscriptions: [] })
    setup({
      game: { locale: 'de' },
    })
    history.replaceState(null, '', '/play?room=3')
    answer(200, { url: 'https://checkout.stripe.com/c/pay/cs_1' })

    expect(await checkoutUrl('pro')).toBe('https://checkout.stripe.com/c/pay/cs_1')

    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe('/api/stripe/checkout')
    expect(init).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ plan: 'pro', returnTo: '/play?room=3' }),
      headers: { 'Authorization': 'Bearer tok-1', 'Accept-Language': 'de' },
    })
  })

  it('opens the portal under the path the options name', async () => {
    setup({
      options: { path: '/billing/' },
    })
    answer(200, { url: 'https://billing.stripe.com/p/session/1' })

    expect(await portalUrl({ returnTo: '/account' })).toBe('https://billing.stripe.com/p/session/1')
    expect(fetchMock.mock.calls[0][0]).toBe('/billing/portal')
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ returnTo: '/account' }))
  })

  it('rejects with why the server turned a request down', async () => {
    setup()
    answer(409, { error: 'Du hast schon ein Abo', code: 'alreadySubscribed' })
    await expect(checkoutUrl('pro')).rejects.toMatchObject({ code: 'alreadySubscribed', message: 'Du hast schon ein Abo', status: 409 })

    answer(401, {})
    const err = await checkoutUrl('pro').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StripeError)
    expect(err).toMatchObject({ code: 'notLoggedIn', message: 'Log in to subscribe' })

    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    await expect(checkoutUrl('pro')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('asks what the player has when it is set up logged in, and tells who listens', async () => {
    logIn()
    answer(200, {
      subscriptions: [pro],
    })
    const heard = vi.fn()
    const stop = onChange(heard)
    const trigger = vi.fn()

    setup({
      game: { trigger },
    })
    expect(isLoaded()).toBe(false)
    await vi.waitFor(() => expect(isLoaded()).toBe(true))

    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/me')
    expect(current()).toEqual([pro])
    expect(isSubscribed()).toBe(true)
    expect(isSubscribed('pro')).toBe(true)
    expect(isSubscribed('plus')).toBe(false)
    expect(heard).toHaveBeenCalledWith([pro])
    expect(trigger).toHaveBeenCalledWith(SUBSCRIPTIONS_CHANGE_EVENT, [pro])
    stop()
  })

  it('asks nothing while logged out', async () => {
    setup()

    expect(await subscriptions()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(isSubscribed()).toBe(false)
  })

  it('forgets what one account has when another logs in', async () => {
    logIn()
    answer(200, {
      subscriptions: [pro],
    })
    setup()
    await vi.waitFor(() => expect(isSubscribed()).toBe(true))

    localStorage.clear()
    window.dispatchEvent(new CustomEvent(AUTH_EVENT, { detail: null }))
    expect(isSubscribed()).toBe(false)

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...session, token: 'tok-2' }))
    answer(200, { subscriptions: [] })
    window.dispatchEvent(new CustomEvent(AUTH_EVENT, { detail: session.account }))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer tok-2')
  })

  it('keeps what a cancellation leaves', async () => {
    logIn()
    answer(200, {
      subscriptions: [pro],
    })
    setup()
    await vi.waitFor(() => expect(isLoaded()).toBe(true))
    answer(200, {
      subscriptions: [
        { ...pro, cancelAtPeriodEnd: true },
      ],
    })

    expect(await cancel()).toEqual([
      { ...pro, cancelAtPeriodEnd: true },
    ])
    expect(fetchMock.mock.calls[1][0]).toBe('/api/stripe/cancel')
    expect(current()[0].cancelAtPeriodEnd).toBe(true)
  })
})

describe('coming back from Stripe', () => {
  it('resolves with nothing on a page Stripe didn\'t open', async () => {
    setup()

    expect(await completeCheckout()).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('has the server look the Checkout up, and tidies the address', async () => {
    logIn()
    history.replaceState(null, '', '/play?room=3&stripe=success&stripe_session=cs_test_1#top')
    answer(200, {
      subscriptions: [pro],
    })
    setup()

    expect(location.href.endsWith('/play?room=3#top')).toBe(true)
    expect(await completeCheckout()).toEqual({
      result: 'success',
      subscriptions: [pro],
      orders: [],
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/checkout/complete')
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ session: 'cs_test_1' }))
    expect(isSubscribed('pro')).toBe(true)
    // Told once
    expect(await completeCheckout()).toBeUndefined()
  })

  it('tells of a Checkout the player left without asking the server', async () => {
    history.replaceState(null, '', '/?stripe=cancelled')
    setup()

    expect(await completeCheckout()).toEqual({ result: 'cancelled', subscriptions: [], orders: [] })
    expect(location.search).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks what the player has after the portal, where it may have changed', async () => {
    logIn()
    history.replaceState(null, '', '/account?stripe=portal')
    answer(200, {
      subscriptions: [
        { ...pro, cancelAtPeriodEnd: true },
      ],
    })
    setup()

    expect(await completeCheckout()).toMatchObject({
      result: 'portal',
      subscriptions: [
        { cancelAtPeriodEnd: true },
      ],
    })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/me')
  })

  it('rejects when the server couldn\'t be asked, and ignores a result it doesn\'t know', async () => {
    logIn()
    history.replaceState(null, '', '/?stripe=success&stripe_session=cs_test_1')
    answer(404, { error: 'That checkout isn\'t yours', code: 'noCheckout' })
    setup()
    await expect(completeCheckout()).rejects.toMatchObject({ code: 'noCheckout' })

    localStorage.clear()
    history.replaceState(null, '', '/?stripe=free-stuff')
    setup()
    expect(await completeCheckout()).toBeUndefined()
  })
})

describe('buying once', () => {
  it('lists what there is to buy', async () => {
    setup()
    answer(200, {
      products: [
        {
          id: 'gems',
          name: '500 gems',
          amount: 499,
          currency: 'usd',
        },
      ],
    })

    expect(await products()).toEqual([
      {
        id: 'gems',
        name: '500 gems',
        amount: 499,
        currency: 'usd',
      },
    ])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/products')
  })

  it('asks the server for the Checkout of a product, to come back to this page', async () => {
    logIn()
    setup()
    history.replaceState(null, '', '/shop?tab=gems')
    answer(200, { url: 'https://checkout.stripe.test/cs_test_1' })

    expect(await buyUrl('gems', { quantity: 2 })).toBe('https://checkout.stripe.test/cs_test_1')

    const [url, init] = fetchMock.mock.calls.at(-1)!
    expect(url).toBe('/api/stripe/buy')
    expect(JSON.parse(init.body) as unknown).toEqual({ product: 'gems', quantity: 2, returnTo: '/shop?tab=gems' })
  })

  it('says why a product can\'t be bought', async () => {
    logIn()
    setup()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    answer(409, { code: 'alreadyBought', error: 'You have this already' })

    await expect(buyUrl('skin')).rejects.toMatchObject({ code: 'alreadyBought', status: 409 })
    answer(409, { code: 'alreadyBought', error: 'You have this already' })
    await expect(buyUrl('skin').catch((err: unknown) => err)).resolves.toBeInstanceOf(StripeError)
  })

  it('knows what the player bought, and tells who listens', async () => {
    logIn()
    answer(200, {
      subscriptions: [],
      orders: [
        gems,
        { ...gems, id: 'cs_test_2', quantity: 1 },
        { ...gems, id: 'cs_test_3', status: 'refunded' },
      ],
    })
    const heard = vi.fn()
    const stop = onOrders(heard)
    const trigger = vi.fn()

    setup({
      game: { trigger },
    })
    await vi.waitFor(() => expect(hasBought('gems')).toBe(true))

    expect(bought('gems')).toBe(3)
    expect(hasBought('skin')).toBe(false)
    expect(currentOrders()).toHaveLength(3)
    expect(heard).toHaveBeenCalledWith(currentOrders())
    expect(trigger).toHaveBeenCalledWith(ORDERS_CHANGE_EVENT, currentOrders())
    stop()

    answer(200, {
      subscriptions: [],
      orders: [gems],
    })
    expect(await orders()).toEqual([gems])
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('comes back from a purchase with its order', async () => {
    logIn()
    history.replaceState(null, '', '/shop?stripe=success&stripe_session=cs_test_1')
    answer(200, {
      subscriptions: [],
      orders: [gems],
      order: gems,
    })
    setup()

    expect(await completeCheckout()).toEqual({
      result: 'success',
      subscriptions: [],
      orders: [gems],
      order: gems,
    })
    expect(bought('gems')).toBe(2)
  })

  it('forgets what was bought when the account changes', async () => {
    logIn()
    answer(200, {
      subscriptions: [],
      orders: [gems],
    })
    setup()
    await vi.waitFor(() => expect(hasBought('gems')).toBe(true))

    localStorage.clear()
    window.dispatchEvent(new CustomEvent(AUTH_EVENT, { detail: null }))

    expect(hasBought('gems')).toBe(false)
  })
})

describe('the game\'s connection', () => {
  function connected(ctx: Record<string, unknown> = {}) {
    const handlers = new Map<string, (data: unknown) => void>()
    const socket = {
      on: vi.fn((event: string, handler: (data: unknown) => void) => void handlers.set(event, handler)),
    }
    const context = {
      options: {},
      game: {
        network: { socket },
      },
      ...ctx,
    } as never
    plugin.setup(context)
    plugin.update(0, context)
    plugin.update(0, context)
    return {
      socket,
      send: (data: unknown) => handlers.get(SUBSCRIPTIONS_MESSAGE)!(data),
      sendOrders: (data: unknown) => handlers.get(ORDERS_MESSAGE)!(data),
    }
  }

  it('keeps what the server sends, listening once per connection', () => {
    const { socket, send } = connected()
    expect(socket.on.mock.calls.map(call => call[0])).toEqual([SUBSCRIPTIONS_MESSAGE, ORDERS_MESSAGE])

    send({
      subscriptions: [pro],
    })
    expect(isSubscribed('pro')).toBe(true)

    send({
      subscriptions: [
        { ...pro, status: 'canceled', active: false },
      ],
    })
    expect(isSubscribed()).toBe(false)

    send(null)
    send({ subscriptions: 'none' })
    expect(current()).toHaveLength(1)
  })

  it('fires the event the server names in the logic graphs', () => {
    const triggerGraphEvent = vi.fn()
    const { send } = connected({
      triggerGraphEvent,
      registerNode: vi.fn(),
    })

    send({
      subscriptions: [pro],
    })
    expect(triggerGraphEvent).not.toHaveBeenCalled()

    send({
      subscriptions: [pro],
      event: { type: 'started', id: 'sub_1', plan: 'pro' },
    })
    expect(triggerGraphEvent).toHaveBeenCalledWith('started', { player: '', plan: 'pro', status: 'active' })

    send({
      subscriptions: [pro],
      event: { type: 'hacked', id: 'sub_1', plan: 'pro' },
    })
    expect(triggerGraphEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps the orders the server sends, and fires their events in the logic graphs', () => {
    const triggerGraphEvent = vi.fn()
    const { sendOrders } = connected({
      triggerGraphEvent,
      registerNode: vi.fn(),
    })

    sendOrders({
      orders: [gems],
    })
    expect(bought('gems')).toBe(2)
    expect(triggerGraphEvent).not.toHaveBeenCalled()

    sendOrders({
      orders: [gems],
      event: {
        type: 'purchased',
        id: 'cs_test_1',
        product: 'gems',
        quantity: 2,
      },
    })
    expect(triggerGraphEvent).toHaveBeenCalledWith('purchased', { player: '', product: 'gems', quantity: 2 })

    sendOrders({
      orders: [
        { ...gems, status: 'refunded' },
      ],
      event: {
        type: 'refunded',
        id: 'cs_test_1',
        product: 'gems',
        quantity: 2,
      },
    })
    expect(hasBought('gems')).toBe(false)
    expect(triggerGraphEvent).toHaveBeenLastCalledWith('refunded', { player: '', product: 'gems', quantity: 2 })

    sendOrders(null)
    sendOrders({ orders: 'none' })
    expect(currentOrders()).toHaveLength(1)
  })
})
