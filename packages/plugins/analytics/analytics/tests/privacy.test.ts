import { describe, expect, it } from 'vitest'
import { anonymizeIp, DailySalt, ipFor, Sessions, visitorId } from '../src/privacy'
import { cleanUrl, referrerOrigin } from '../src/protocol'
import { isBot, parseUserAgent } from '../src/userAgent'

describe('anonymizeIp', () => {
  it('zeroes the host part', () => {
    expect(anonymizeIp('203.0.113.77')).toBe('203.0.113.0')
    expect(anonymizeIp('::ffff:203.0.113.77')).toBe('203.0.113.0')
    expect(anonymizeIp('2001:db8:85a3:8d3:1319:8a2e:370:7348')).toBe('2001:db8:85a3::')
    expect(anonymizeIp('2001:db8::1')).toBe('2001:db8:0::')
    expect(anonymizeIp('not an ip')).toBe('')
  })

  it('gives what the mode says', () => {
    expect(ipFor('none', '203.0.113.77')).toBeUndefined()
    expect(ipFor('full', '203.0.113.77')).toBe('203.0.113.77')
    expect(ipFor('anonymized', '203.0.113.77')).toBe('203.0.113.0')
  })
})

describe('visitor ids', () => {
  it('change with the salt', () => {
    const a = visitorId('salt-1', 'game', '203.0.113.7', 'ua')
    expect(a).toBe(visitorId('salt-1', 'game', '203.0.113.7', 'ua'))
    expect(a).not.toBe(visitorId('salt-2', 'game', '203.0.113.7', 'ua'))
  })

  it('get a new salt every day, in memory without a database', async () => {
    let now = Date.parse('2026-12-06T23:59:00Z')
    const salt = new DailySalt(undefined, '', () => now)
    const today = await salt.get()
    expect(await salt.get()).toBe(today)
    now += 120_000
    expect(await salt.get()).not.toBe(today)
  })
})

describe('sessions', () => {
  it('end after the timeout', () => {
    let now = 0
    const sessions = new Sessions(1000, () => now)
    const first = sessions.of('v')
    now = 900
    expect(sessions.of('v')).toBe(first)
    now = 1800
    expect(sessions.of('v')).toBe(first)
    now = 2900
    expect(sessions.of('v')).not.toBe(first)
  })
})

describe('urls', () => {
  it('keep the path and tracking parameters only', () => {
    expect(cleanUrl('https://game.example/a/b?utm_campaign=x&session=abc#h')).toBe('/a/b?utm_campaign=x')
    expect(cleanUrl('/reset?token=abc')).toBe('/reset')
    expect(referrerOrigin('https://site.example/path?q=me')).toBe('https://site.example')
    expect(referrerOrigin('android-app://x')).toBeUndefined()
  })
})

describe('user agents', () => {
  it('are reduced to browser, system and device', () => {
    expect(parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'))
      .toEqual({ browser: 'Edge', os: 'macOS', device: 'desktop' })
    expect(parseUserAgent('Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0'))
      .toEqual({ browser: 'Firefox', os: 'Android', device: 'mobile' })
    expect(parseUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'))
      .toEqual({ browser: 'Safari', os: 'iOS', device: 'tablet' })
  })

  it('tell bots', () => {
    expect(isBot(undefined)).toBe(true)
    expect(isBot('curl/8.0')).toBe(true)
    expect(isBot('Mozilla/5.0 (compatible; bingbot/2.0)')).toBe(true)
    expect(isBot('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36')).toBe(false)
  })
})
