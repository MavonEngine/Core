import type { ServerPluginContext } from '@mavonengine/core/Plugins/types'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { MailInput } from '../src/mails'
import { negotiateLocale, parseAcceptLanguage } from '@mavonengine/core/I18n/locale'
import Translations, { pluginMessageKey } from '@mavonengine/core/I18n/Translations'
import { identityOf } from '@mavonengine/core/Networking/identity'
import { runPluginMigrations } from '@mavonengine/core/Plugins/Database/migrate'
import { tableName } from '@mavonengine/core/Plugins/Database/tables'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPasswordMail, verifyEmailMail } from '../src/mails'
import { english, ERRORS, MESSAGES } from '../src/messages'
import plugin from '../src/server'
import { memoryDb } from './memoryDb'

/** What the auth API answers: the fields these tests read */
interface AuthAnswer {
  token: string
  account: { id: string, name: string, email: string | null, emailVerified: boolean, guest?: boolean }
  accounts: { id: string, [key: string]: unknown }[]
  total: number
  error: string
  expiresAt: string
}

const PKG = '@mavonengine/auth'
const LINK_RE = /https?:\/\/\S+token=([\w%-]+)/
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()))
})

/** What a game's locales/de.json says of the plugin's texts */
const GERMAN = {
  [`${PKG}:`]: {
    error: {
      usernameTaken: 'Der Name ist schon vergeben',
      wrongCredentials: 'Name oder Passwort stimmen nicht',
      passwordTooShort: 'Ein Passwort hat mindestens {min} Zeichen',
      linkGone: 'Dieser Link funktioniert nicht mehr.',
      tooManyLogins: {
        one: 'Zu viele Versuche, probiere es in {count} Minute wieder',
        other: 'Zu viele Versuche, probiere es in {count} Minuten wieder',
      },
    },
    mail: {
      greeting: 'Hallo {name},',
      reset: { subject: 'Passwort zurücksetzen', button: 'Neues Passwort wählen' },
      verify: { subject: 'Bestätige deine E-Mail-Adresse' },
    },
    page: {
      reset: { title: 'Passwort zurücksetzen', password: 'Neues Passwort' },
    },
  },
}

/** The plugin on a server of its own, on a core with translations, and a mail plugin that keeps what it is given */
async function started(options: Record<string, unknown> = {}) {
  const db = memoryDb()
  await runPluginMigrations(db, PKG, plugin.migrations)

  const translations = new Translations()
  translations.add('de', GERMAN, 'files')
  const sent: MailInput[] = []
  const ctx = {
    package: PKG,
    options,
    server: {},
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    db,
    requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
    table: (name: string) => tableName(PKG, name),
    identity: identityOf,
    appUrl: 'https://game.example',
    appName: undefined,
    plugin: (pkg: string) => (pkg === '@mavonengine/mail'
      ? {
          send: async (input: MailInput) => void sent.push(input),
        }
      : undefined),
    // As core gives them to a plugin
    translations: (messages: Record<string, Record<string, unknown>>) => {
      for (const [locale, tree] of Object.entries(messages))
        translations.add(locale, tree as never, 'defaults', pluginMessageKey(PKG, ''))
    },
    t: (key: string, params?: Record<string, string | number>, locale?: string) => translations.t(pluginMessageKey(PKG, key), params, locale),
    requestLocale: (req: IncomingMessage) => negotiateLocale(parseAcceptLanguage(req.headers['accept-language']), translations.locales) ?? translations.fallback,
  } as unknown as ServerPluginContext

  await plugin.setup(ctx)
  const app = express()
  plugin.http(app, ctx)
  const listening = app.listen(0)
  await new Promise(resolve => listening.once('listening', resolve))
  const origin = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`
  closers.push(async () => {
    plugin.destroy(ctx)
    await new Promise(resolve => listening.close(resolve))
  })

  async function request(method: string, path: string, { body, form, language }: { body?: unknown, form?: Record<string, string>, language?: string } = {}) {
    const headers: Record<string, string> = {}
    if (language)
      headers['Accept-Language'] = language
    let payload: string | undefined
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      payload = new URLSearchParams(form).toString()
    }
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const res = await fetch(`${origin}${path}`, { method, headers, body: payload })
    const text = await res.text()
    let json: AuthAnswer | undefined
    try {
      json = JSON.parse(text) as AuthAnswer
    }
    catch {}
    return {
      status: res.status,
      headers: res.headers,
      // What the test expects the route to answer
      json: json as AuthAnswer,
      text,
    }
  }

  const register = (username: string, language?: string, email?: string) => request('POST', '/api/auth/register', {
    body: { username, password: 'correct horse', email },
    language,
  })

  return {
    request,
    register,
    sent,
    translations,
  }
}

describe('the plugin\'s English texts', () => {
  it('fill in their values and pick the form for one or several', () => {
    expect(english('error.usernameTaken')).toBe('That username is taken')
    expect(english('error.passwordTooShort', { min: 8 })).toBe('A password has at least 8 characters')
    expect(english('error.tooManyLogins', { count: 1 })).toBe('Too many failed logins, try again in 1 minute')
    expect(english('error.tooManyLogins', { count: 4 })).toBe('Too many failed logins, try again in 4 minutes')
    expect(english('mail.verify.subject')).toBe('Confirm your email address')
    expect(english('no.such.key')).toBe('no.such.key')
  })

  it('are what the mails say without a translation', () => {
    const verify = verifyEmailMail('ada@example.com', 'Ada', 'https://x/v', 'Mygame')
    expect(verify.subject).toBe('Confirm your email address')
    expect(verify.text).toContain('Please confirm that ada@example.com is your email address for Mygame.')
    expect(verify.html).toContain('Confirm my email')

    const reset = resetPasswordMail('ada@example.com', 'Ada', 'https://x/r')
    expect(reset.text).toContain('Someone asked to reset the password of your account Ada. Choose a new one with this link.')
    expect(reset.text).toContain('The link works for 60 minutes, once.')
  })

  it('have a code each, the keys a project translates', () => {
    expect(Object.keys(MESSAGES.error)).toEqual(Object.keys(ERRORS))
    expect(ERRORS.wrongCredentials).toBe('Wrong username or password')
  })
})

describe('auth in the player\'s language', () => {
  it('answers errors in the language asked for, with the same code in each', async () => {
    const { register } = await started()
    expect((await register('Ada')).status).toBe(201)

    const english = await register('ada')
    expect(english.status).toBe(409)
    expect(english.json).toEqual({ error: 'That username is taken', code: 'usernameTaken' })

    const german = await register('ADA', 'de-AT, en;q=0.5')
    expect(german.json).toEqual({ error: 'Der Name ist schon vergeben', code: 'usernameTaken' })

    // A language the game has no texts in gets the default one's
    expect((await register('ada', 'ja')).json.error).toBe('That username is taken')
  })

  it('fills in values, and falls back to English for what the game didn\'t translate', async () => {
    const { request } = await started()

    const short = await request('POST', '/api/auth/register', {
      body: { username: 'Ada', password: 'short' },
      language: 'de',
    })
    expect(short.json).toEqual({ error: 'Ein Passwort hat mindestens 8 Zeichen', code: 'passwordTooShort' })

    const name = await request('POST', '/api/auth/register', {
      body: { username: 'a', password: 'correct horse' },
      language: 'de',
    })
    expect(name.json).toEqual({ error: 'A username is 3 to 32 letters, digits, "_", "." or "-"', code: 'invalidUsername' })
  })

  it('tells how long to wait in the language\'s plural, and keeps Retry-After', async () => {
    const { request, register } = await started({ loginAttempts: 1, loginWindowMinutes: 1 })
    await register('Ada')
    const login = (language: string) => request('POST', '/api/auth/login', {
      body: { username: 'Ada', password: 'wrong horse' },
      language,
    })

    expect((await login('de')).json).toEqual({ error: 'Name oder Passwort stimmen nicht', code: 'wrongCredentials' })
    const blocked = await login('de')
    expect(blocked.status).toBe(429)
    expect(blocked.json).toEqual({ error: 'Zu viele Versuche, probiere es in 1 Minute wieder', code: 'tooManyLogins' })
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('has no code for what only the game\'s own mistake causes', async () => {
    const { request } = await started()
    const res = await request('POST', '/api/auth/login', {
      body: { username: 7 },
    })
    expect(res.json).toEqual({ error: 'Expected { username, password }' })
  })

  it('mails in the language of the request that asks for it', async () => {
    const { request, register, sent } = await started()
    await register('Ada', 'de', 'ada@example.com')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0].subject).toBe('Bestätige deine E-Mail-Adresse')
    expect(sent[0].text).toContain('Hallo Ada,')
    // Not translated by this game: the English text
    expect(sent[0].text).toContain('Please confirm that ada@example.com is your email address.')

    await request('POST', '/api/auth/forgot-password', {
      body: { email: 'ada@example.com' },
      language: 'de',
    })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1].subject).toBe('Passwort zurücksetzen')
    expect(sent[1].html).toContain('Neues Passwort wählen')

    await register('Bob', undefined, 'bob@example.com')
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    expect(sent[2].subject).toBe('Confirm your email address')
  })

  it('shows its pages in the browser\'s language', async () => {
    const { request, register, sent } = await started()
    await register('Ada', undefined, 'ada@example.com')
    await request('POST', '/api/auth/forgot-password', {
      body: { email: 'ada@example.com' },
    })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const token = decodeURIComponent(LINK_RE.exec(sent[1].text)![1])

    const page = await request('GET', `/api/auth/reset-password?token=${encodeURIComponent(token)}`, { language: 'de' })
    expect(page.text).toContain('<html lang="de">')
    expect(page.text).toContain('<title>Passwort zurücksetzen</title>')
    expect(page.text).toContain('Neues Passwort')
    expect(page.text).toContain('Set the password')

    const short = await request('POST', '/api/auth/reset-password', {
      form: { token, password: 'short', confirm: 'short' },
      language: 'de',
    })
    expect(short.status).toBe(400)
    expect(short.text).toContain('Ein Passwort hat mindestens 8 Zeichen')

    const gone = await request('GET', '/api/auth/reset-password?token=nope', { language: 'de' })
    expect(gone.text).toContain('Dieser Link funktioniert nicht mehr.')
    expect((await request('GET', '/api/auth/reset-password?token=nope')).text).toContain('<html lang="en">')
  })

  it('lets a game change the English wording too', async () => {
    const { register, translations } = await started()
    translations.add('en', { [`${PKG}:error.usernameTaken`]: 'Somebody got there first' }, 'files')
    await register('Ada')

    expect((await register('ada')).json).toEqual({ error: 'Somebody got there first', code: 'usernameTaken' })
  })
})
