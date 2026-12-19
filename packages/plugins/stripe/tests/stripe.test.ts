import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { encodeForm, idOf, signWebhook, verifyWebhook, WebhookError } from '../src/stripe'

const SECRET = 'whsec_test'
const NOW = 1_800_000_000_000
const T = NOW / 1000

function body(event: unknown = {
  id: 'evt_1',
  type: 'invoice.paid',
  data: {
    object: { id: 'in_1' },
  },
}): Buffer {
  return Buffer.from(JSON.stringify(event))
}

describe('encodeForm', () => {
  it('nests the way Stripe reads a form', () => {
    const form = new URLSearchParams(encodeForm({
      mode: 'subscription',
      line_items: [
        { price: 'price_1', quantity: 1 },
      ],
      metadata: { account: 'a b' },
      allow_promotion_codes: true,
      left_out: undefined,
    }))

    expect([
      ...form.entries(),
    ]).toEqual([
      ['mode', 'subscription'],
      ['line_items[0][price]', 'price_1'],
      ['line_items[0][quantity]', '1'],
      ['metadata[account]', 'a b'],
      ['allow_promotion_codes', 'true'],
    ])
  })
})

describe('verifyWebhook', () => {
  it('takes an event signed with the endpoint\'s secret', () => {
    const payload = body()
    expect(verifyWebhook(payload, signWebhook(payload, SECRET, T), SECRET, 300, NOW)).toMatchObject({ id: 'evt_1', type: 'invoice.paid' })
  })

  it('takes any of the signatures sent while a secret is rolled', () => {
    const payload = body()
    const [t, good] = signWebhook(payload, SECRET, T).split(',')
    expect(verifyWebhook(payload, `${t},v1=${'0'.repeat(64)},${good},v0=ignored`, SECRET, 300, NOW).id).toBe('evt_1')
  })

  it('turns down another secret, a changed body and a missing header', () => {
    const payload = body()
    expect(() => verifyWebhook(payload, signWebhook(payload, 'whsec_other', T), SECRET, 300, NOW)).toThrow(WebhookError)
    expect(() => verifyWebhook(body({
      id: 'evt_2',
      type: 'x',
      data: { object: {} },
    }), signWebhook(payload, SECRET, T), SECRET, 300, NOW)).toThrow(WebhookError)
    expect(() => verifyWebhook(payload, undefined, SECRET, 300, NOW)).toThrow(WebhookError)
    expect(() => verifyWebhook(payload, 'v1=abc', SECRET, 300, NOW)).toThrow(WebhookError)
  })

  it('turns down one that is too old, so a recorded webhook can\'t be sent again later', () => {
    const payload = body()
    expect(() => verifyWebhook(payload, signWebhook(payload, SECRET, T - 301), SECRET, 300, NOW)).toThrow('too old')
    expect(verifyWebhook(payload, signWebhook(payload, SECRET, T - 299), SECRET, 300, NOW).id).toBe('evt_1')
  })

  it('turns down what is signed but no event', () => {
    const payload = Buffer.from('{"hello":1}')
    expect(() => verifyWebhook(payload, signWebhook(payload, SECRET, T), SECRET, 300, NOW)).toThrow('no event')
    const text = Buffer.from('not json')
    expect(() => verifyWebhook(text, signWebhook(text, SECRET, T), SECRET, 300, NOW)).toThrow('no JSON')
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
