import { describe, expect, it } from 'vitest'
import { safeReturnTo } from '../src/protocol'
import { parseProviders, profileFrom } from '../src/providers'

const env = {
  MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET: 'g-secret',
  MAVONENGINE_OAUTH_FACEBOOK_CLIENT_SECRET: 'f-secret',
  MAVONENGINE_OAUTH_MY_SSO_CLIENT_SECRET: 's-secret',
}

describe('providers', () => {
  it('knows Google and Facebook from a client id', () => {
    const { providers, problems } = parseProviders({
      google: { clientId: 'g-id' },
      facebook: { clientId: 'f-id' },
    }, env)

    expect(problems).toEqual([])
    expect(providers.get('google')).toEqual({
      id: 'google',
      name: 'Google',
      clientId: 'g-id',
      clientSecret: 'g-secret',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
      scopes: ['openid', 'email', 'profile'],
      params: {},
      fields: {
        id: ['sub'],
        name: ['name'],
        email: ['email'],
        emailVerified: ['email_verified'],
      },
    })
    expect(providers.get('facebook')).toMatchObject({
      name: 'Facebook',
      clientSecret: 'f-secret',
      scopes: ['public_profile', 'email'],
      fields: {
        id: ['id'],
        name: ['name'],
        email: ['email'],
        emailVerified: [],
      },
    })
  })

  it('takes the client id from the environment too, and leaves a provider off without its secret', () => {
    const { providers, problems } = parseProviders({
      google: {},
      facebook: { clientId: 'f-id' },
      github: false,
    }, {
      MAVONENGINE_OAUTH_GOOGLE_CLIENT_ID: 'env-id',
      MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET: 'g-secret',
    })

    expect(providers.get('google')?.clientId).toBe('env-id')
    expect([
      ...providers.keys(),
    ]).toEqual(['google'])
    expect(problems).toEqual(['Facebook is off, it needs its client secret in MAVONENGINE_OAUTH_FACEBOOK_CLIENT_SECRET'])
  })

  it('refuses a client secret in the options, which the game\'s client is built with', () => {
    const { providers, problems } = parseProviders({
      google: { clientId: 'g-id', clientSecret: 'oops' },
    }, env)

    expect(providers.size).toBe(0)
    expect(problems).toEqual([
      expect.stringContaining('"clientSecret" must not be in mavonengine.json'),
    ])
    expect(problems[0]).toContain('MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET')
    expect(problems[0]).not.toContain('oops')
  })

  it('takes any provider with its URLs, over https only', () => {
    const sso = {
      name: 'My SSO',
      clientId: 's-id',
      authorizeUrl: 'https://sso.example/authorize',
      tokenUrl: 'https://sso.example/token',
      userUrl: 'https://sso.example/me',
      scopes: ['identify'],
      params: { prompt: 'consent', state: 'mine', client_id: 'other' },
      fields: {
        name: ['global_name', 'username'],
        emailVerified: 'verified',
      },
    }
    const { providers, problems } = parseProviders({
      'my-sso': sso,
      'plain': { ...sso, tokenUrl: 'http://sso.example/token' },
      'Bad Id': sso,
      'password': sso,
    }, { ...env, MAVONENGINE_OAUTH_PLAIN_CLIENT_SECRET: 'p' })

    expect([
      ...providers.keys(),
    ]).toEqual(['my-sso'])
    expect(providers.get('my-sso')).toMatchObject({
      params: { prompt: 'consent' },
      fields: {
        id: ['sub', 'id'],
        name: ['global_name', 'username'],
        email: ['email'],
        emailVerified: ['verified'],
      },
    })
    expect(problems).toEqual([
      'My SSO is off, it needs an https "tokenUrl"',
      expect.stringContaining('"Bad Id" can\'t be a provider\'s id'),
      expect.stringContaining('"password" can\'t be a provider\'s id'),
    ])
  })

  it('reads the user from what the provider answers', () => {
    const { providers } = parseProviders({
      'google': { clientId: 'g' },
      'facebook': { clientId: 'f' },
      'my-sso': {
        clientId: 's',
        authorizeUrl: 'https://sso.example/authorize',
        tokenUrl: 'https://sso.example/token',
        userUrl: 'https://sso.example/me',
        fields: {
          name: ['global_name', 'username'],
          emailVerified: 'verified',
        },
      },
    }, env)

    expect(profileFrom(providers.get('google')!, {
      sub: '108',
      name: 'Ada',
      email: 'ada@example.com',
      email_verified: true,
    }))
      .toEqual({
        id: '108',
        name: 'Ada',
        email: 'ada@example.com',
        emailVerified: true,
      })
    // Facebook never says an email was confirmed, whatever else is in its answer
    expect(profileFrom(providers.get('facebook')!, {
      id: '42',
      name: 'Bob',
      email: 'bob@example.com',
      email_verified: true,
    }))
      .toEqual({
        id: '42',
        name: 'Bob',
        email: 'bob@example.com',
        emailVerified: false,
      })
    expect(profileFrom(providers.get('facebook')!, { id: '42', name: 'Bob' }))
      .toEqual({
        id: '42',
        name: 'Bob',
        email: undefined,
        emailVerified: false,
      })
    expect(profileFrom(providers.get('my-sso')!, {
      id: 7,
      global_name: null,
      username: 'grace',
      verified: true,
    }))
      .toEqual({
        id: '7',
        name: 'grace',
        email: undefined,
        emailVerified: false,
      })
    expect(profileFrom(providers.get('google')!, { name: 'Nobody' })).toBeUndefined()
    expect(profileFrom(providers.get('google')!, {
      sub: { nested: true },
    })).toBeUndefined()
    expect(profileFrom(providers.get('google')!, 'nope')).toBeUndefined()
  })
})

describe('safeReturnTo', () => {
  it('keeps paths of the game and nothing else', () => {
    expect(safeReturnTo('/play?room=3')).toBe('/play?room=3')
    expect(safeReturnTo('/play#top')).toBe('/play')
    for (const bad of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      'play',
      '',
      undefined,
      42,
      '/a\nb',
      `/${'a'.repeat(2000)}`,
    ])
      expect(safeReturnTo(bad), String(bad)).toBe('/')
  })
})
