// @vitest-environment jsdom

import type { Mock } from 'vitest'
import { currentAccount, STORAGE_KEY } from '@mavonengine/auth/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, { completeLogin, loginUrl, OAuthError, providers } from '../src/client'

const ada = { id: 'acc-1', name: 'Ada' }
const session = { token: 'tok-1', account: ada, expiresAt: '2027-01-15T00:00:00.000Z' }

let fetchMock: Mock<(url: string, init: { headers: Record<string, string>, body: string }) => Promise<Response>>

function answer(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce(Response.json(body, { status }))
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/')
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  plugin.setup({ options: {} } as never)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('oauth client', () => {
  it('lists the providers', async () => {
    answer(200, {
      providers: [
        { id: 'google', name: 'Google' },
      ],
    })

    expect(await providers()).toEqual([
      { id: 'google', name: 'Google' },
    ])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/oauth/providers')
  })

  it('starts a login that comes back to this page', async () => {
    history.replaceState(null, '', '/play?room=3')
    answer(200, { url: 'https://accounts.example/login?state=abc' })

    expect(await loginUrl('google')).toBe('https://accounts.example/login?state=abc')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/auth/oauth/google/start')
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      body: JSON.stringify({ returnTo: '/play?room=3' }),
    })
    expect(init.headers.Authorization).toBeUndefined()
  })

  it('sends the session along, so a guest keeps its account and a player can add a login', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    plugin.setup({
      options: { path: '/auth/social/' },
    } as never)
    answer(200, { url: 'https://accounts.example/login' })

    await loginUrl('facebook', { link: true, returnTo: '/account' })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/auth/social/facebook/start')
    expect(init.headers.Authorization).toBe('Bearer tok-1')
    expect(JSON.parse(init.body)).toEqual({ returnTo: '/account', link: true })
  })

  it('rejects when the login can\'t be started', async () => {
    answer(404, { error: 'This server has no such login' })
    await expect(loginUrl('nope')).rejects.toMatchObject({ code: 'failed', status: 404, message: 'This server has no such login' })

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(loginUrl('google')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('does nothing on a page no login opened', async () => {
    history.replaceState(null, '', '/play?room=3')

    expect(await completeLogin()).toBeUndefined()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(location.search).toBe('?room=3')
  })

  it('fetches the session when the browser comes back, and logs in with it', async () => {
    history.replaceState(null, '', '/play?room=3&oauth=google#top')
    answer(200, session)

    expect(await completeLogin()).toEqual(ada)

    expect(fetchMock.mock.calls[0]).toEqual([
      '/api/auth/oauth/complete',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    ])
    expect(currentAccount()).toEqual(ada)
    expect(`${location.pathname}${location.search}${location.hash}`).toBe('/play?room=3#top')
  })

  it('rejects with why a login didn\'t work, once', async () => {
    history.replaceState(null, '', '/?oauth_error=cancelled')

    const error = await completeLogin().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(OAuthError)
    expect(error).toMatchObject({ code: 'cancelled', message: 'The login was cancelled' })
    expect(location.search).toBe('')
    expect(await completeLogin()).toBeUndefined()

    history.replaceState(null, '', '/?oauth_error=%3Cscript%3E')
    await expect(completeLogin()).rejects.toMatchObject({ code: 'failed' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects when the session was fetched already', async () => {
    history.replaceState(null, '', '/?oauth=google')
    answer(404, { error: 'No login is waiting: it took too long or was fetched already' })

    await expect(completeLogin()).rejects.toMatchObject({ code: 'expired', status: 404 })
    expect(currentAccount()).toBeUndefined()
  })
})
