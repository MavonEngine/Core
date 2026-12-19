import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { createStripeClient, currencyDigits, formatAmount, idOf, isStripeError, signWebhook, wholeUnitsOnly } from '../src/stripe'

const SECRET = 'whsec_test'

describe('the Stripe client', () => {
  it('asks Stripe itself unless told another address', () => {
    expect(createStripeClient({ secretKey: 'sk_test_1' }).getApiField('host')).toBe('api.stripe.com')

    const local = createStripeClient({ secretKey: 'sk_test_1', apiUrl: 'http://localhost:12111' })
    expect(local.getApiField('host')).toBe('localhost')
    expect(local.getApiField('port')).toBe('12111')
    expect(local.getApiField('protocol')).toBe('http')
  })

  it('asks with the API version of the options, else the SDK\'s', () => {
    const pinned = createStripeClient({ secretKey: 'sk_test_1', apiVersion: '2025-03-31.basil' })

    expect(pinned.getApiField('version')).toBe('2025-03-31.basil')
    expect(createStripeClient({ secretKey: 'sk_test_1' }).getApiField('version')).not.toBe('2025-03-31.basil')
  })

  it('tells Stripe\'s refusals from other errors', async () => {
    const client = createStripeClient({ secretKey: 'sk_test_1', apiUrl: 'http://127.0.0.1:1' })
    const err = await client.customers.retrieve('cus_1').catch((e: unknown) => e)

    expect(isStripeError(err)).toBe(true)
    expect(isStripeError(new Error('other'))).toBe(false)
  })
})

describe('signWebhook', () => {
  const client = createStripeClient({ secretKey: 'sk_test_1' })
  const payload = JSON.stringify({
    id: 'evt_1',
    type: 'invoice.paid',
    data: {
      object: { id: 'in_1' },
    },
  })

  it('signs the way Stripe does, so the SDK takes it', () => {
    expect(client.webhooks.constructEvent(Buffer.from(payload), signWebhook(payload, SECRET), SECRET).id).toBe('evt_1')
    expect(client.webhooks.constructEvent(payload, signWebhook(Buffer.from(payload), SECRET), SECRET).type).toBe('invoice.paid')
  })

  it('is turned down with another secret, a changed body or an old time', () => {
    expect(() => client.webhooks.constructEvent(payload, signWebhook(payload, 'whsec_other'), SECRET)).toThrow()
    expect(() => client.webhooks.constructEvent(`${payload} `, signWebhook(payload, SECRET), SECRET)).toThrow()
    expect(() => client.webhooks.constructEvent(payload, signWebhook(payload, SECRET, Math.floor(Date.now() / 1000) - 301), SECRET)).toThrow()
  })
})

describe('amounts', () => {
  it('knows how many digits a currency has', () => {
    expect(currencyDigits('usd')).toBe(2)
    expect(currencyDigits('jpy')).toBe(0)
    expect(currencyDigits('nonsense')).toBe(2)
    // Stripe counts these two in hundredths, though they have none
    expect(currencyDigits('isk')).toBe(2)
    expect(currencyDigits('UGX')).toBe(2)
    expect(wholeUnitsOnly('isk')).toBe(true)
    expect(wholeUnitsOnly('jpy')).toBe(false)
  })

  it('says an amount in words', () => {
    expect(formatAmount(499, 'usd')).toBe('$4.99')
    expect(formatAmount(500, 'jpy')).toBe('¥500')
    expect(formatAmount(50000, 'isk')).toBe('ISK\u00A0500')
  })
})

describe('idOf', () => {
  it('reads an id given as such or as the expanded object', () => {
    expect(idOf('cus_1')).toBe('cus_1')
    expect(idOf({ id: 'cus_2' })).toBe('cus_2')
    expect(idOf(null)).toBeUndefined()
    expect(idOf('')).toBeUndefined()
  })
})
