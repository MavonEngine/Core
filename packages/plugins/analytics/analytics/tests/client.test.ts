// @vitest-environment jsdom
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { Mock } from 'vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Client = typeof import('../src/client')

let fetchMock: Mock<(url: string, init: RequestInit) => Promise<Response>>
const originalPush = history.pushState
const originalReplace = history.replaceState

/** A fresh copy of the client module, set up as the game would */
async function load(options: Record<string, unknown> = {}): Promise<Client> {
  vi.resetModules()
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('mavonengine.analytics.client')]
  const client = await import('../src/client')
  client.default.setup!({
    options: { flushMs: 0, ...options },
  } as unknown as ClientPluginContext)
  return client
}

/** The events of every request sent so far */
function sent(): { type: string, url: string, name?: string, referrer?: string, data?: unknown }[] {
  return fetchMock.mock.calls.flatMap(([, init]) => (JSON.parse(String(init.body)) as { events: ReturnType<typeof sent> }).events)
}

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)
  localStorage.clear()
  history.pushState = originalPush
  history.replaceState = originalReplace
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  vi.unstubAllGlobals()
  Object.defineProperty(navigator, 'doNotTrack', { value: null, configurable: true })
})

describe('the client', () => {
  it('tracks the first page and every change of path, without cookies or ids in the browser', async () => {
    window.history.replaceState(null, '', '/?utm_source=x&token=secret')
    await load()
    history.pushState(null, '', '/shop')
    history.replaceState(null, '', '/shop')
    history.pushState(null, '', '/shop#cart')

    expect(sent().map(event => event.url)).toEqual(['/?utm_source=x', '/shop'])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/analytics/collect')
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit' })
    expect(document.cookie).toBe('')
    expect(localStorage.length).toBe(0)
  })

  it('tracks custom events', async () => {
    const client = await load({ autoTrack: false })
    client.track('level_complete', { level: 3 })
    expect(sent()).toEqual([
      expect.objectContaining({
        type: 'event',
        name: 'level_complete',
        url: '/',
        data: { level: 3 },
      }),
    ])
    expect(() => client.track('')).toThrow()
  })

  it('sends nothing to whoever asks not to be tracked', async () => {
    Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true })
    const client = await load()
    client.track('x')
    expect(client.isTracking()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops when the player opts out, and remembers it', async () => {
    const client = await load()
    client.setConsent(false)
    client.track('x')
    expect(sent().map(event => event.type)).toEqual(['pageview'])
    expect(localStorage.getItem('mavonengine.analytics.consent')).toBe('denied')

    const again = await load()
    again.track('y')
    expect(sent().map(event => event.type)).toEqual(['pageview'])
  })

  it('waits for consent when it is required, then counts the page they are on', async () => {
    const client = await load({ requireConsent: true })
    client.track('before')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(client.consent()).toBe('unset')

    client.setConsent(true)
    client.track('after')
    expect(sent().map(event => event.name ?? event.type)).toEqual(['pageview', 'after'])
    expect(client.consent()).toBe('granted')
  })

  it('sends events together and as the page is hidden', async () => {
    const beacon = vi.fn(() => true)
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true })
    const client = await load({ flushMs: 60_000, autoTrack: false })
    client.track('a')
    client.track('b')
    expect(fetchMock).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('pagehide'))
    expect(beacon).toHaveBeenCalledTimes(1)
    const [url, blob] = beacon.mock.calls[0] as unknown as [string, Blob]
    expect(url).toBe('/api/analytics/collect')
    expect((JSON.parse(await blob.text()) as { events: { name: string }[] }).events.map(event => event.name)).toEqual(['a', 'b'])
  })
})
