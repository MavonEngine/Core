import { describe, expect, it, vi } from 'vitest'
import Translations, { flattenMessages, formatMessage, pluginMessageKey } from '../../src/I18n/Translations'

describe('translations', () => {
  it('flattens groups into dotted keys, keeping plural forms whole', () => {
    const flat = flattenMessages({
      menu: {
        play: 'Play',
        sub: { quit: 'Quit' },
      },
      coins: { one: '{count} coin', other: '{count} coins' },
      nonsense: 7,
      list: ['a'],
    })

    expect(Object.fromEntries(flat)).toEqual({
      'menu.play': 'Play',
      'menu.sub.quit': 'Quit',
      'coins': { one: '{count} coin', other: '{count} coins' },
    })
  })

  it('keys a plugin\'s messages <package>:<key>, flat or as a group', () => {
    const flat = flattenMessages({
      '@mavonengine/auth:error.taken': 'Taken',
      '@mavonengine/auth:': {
        mail: { subject: 'Hi' },
      },
    })

    expect([
      ...flat.keys(),
    ]).toEqual(['@mavonengine/auth:error.taken', '@mavonengine/auth:mail.subject'])
    expect(pluginMessageKey('@mavonengine/auth', 'error.taken')).toBe('@mavonengine/auth:error.taken')
  })

  it('fills in placeholders and leaves unknown ones', () => {
    expect(formatMessage('Hi {name}, {count} new', { name: 'Ada', count: 0 })).toBe('Hi Ada, 0 new')
    expect(formatMessage('Hi {name}')).toBe('Hi {name}')
  })

  it('picks the plural form of the language', () => {
    const coins = { zero: 'No coins', one: '{count} coin', other: '{count} coins' }
    expect(formatMessage(coins, { count: 0 }, 'en')).toBe('No coins')
    expect(formatMessage(coins, { count: 1 }, 'en')).toBe('1 coin')
    expect(formatMessage(coins, { count: 5 }, 'en')).toBe('5 coins')
    expect(formatMessage(coins, {}, 'en')).toBe('{count} coins')

    const polish = {
      one: '{count} plik',
      few: '{count} pliki',
      many: '{count} plików',
      other: '{count} pliku',
    }
    expect(formatMessage(polish, { count: 3 }, 'pl')).toBe('3 pliki')
    expect(formatMessage(polish, { count: 5 }, 'pl')).toBe('5 plików')
  })

  it('reads the most specific locale, then the fallback, then answers the key', () => {
    const translations = new Translations()
    translations.add('en', { hello: 'Hello', bye: 'Bye', only: 'English only' })
    translations.add('de', { hello: 'Hallo', bye: 'Tschüss' })
    translations.add('de-AT', { hello: 'Servus' })

    expect(translations.t('hello', undefined, 'de-AT')).toBe('Servus')
    expect(translations.t('bye', undefined, 'de-AT')).toBe('Tschüss')
    expect(translations.t('only', undefined, 'de-AT')).toBe('English only')
    expect(translations.t('hello')).toBe('Hello')
    expect(translations.t('hello', undefined, 'not a locale')).toBe('Hello')
    expect(translations.t('missing', undefined, 'de')).toBe('missing')
    expect(translations.locales).toEqual(['de', 'de-AT', 'en'])
    expect(translations.has('only', 'de')).toBe(true)
    expect(translations.has('missing', 'de')).toBe(false)
  })

  it('falls back to the default locale the game sets', () => {
    const translations = new Translations()
    translations.fallback = 'de'
    translations.add('de', { hello: 'Hallo' })
    translations.add('en', { hello: 'Hello' })

    expect(translations.t('hello', undefined, 'fr')).toBe('Hallo')
    translations.fallback = 'nonsense!'
    expect(translations.fallback).toBe('en')
  })

  it('lets the project change a plugin\'s message, per language', () => {
    const translations = new Translations()
    translations.add('en', {
      error: { taken: 'That username is taken' },
    }, 'defaults', '@mavonengine/auth:')
    translations.add('de', { '@mavonengine/auth:error.taken': 'Der Name ist vergeben' }, 'files')

    const key = pluginMessageKey('@mavonengine/auth', 'error.taken')
    expect(translations.t(key, undefined, 'en')).toBe('That username is taken')
    expect(translations.t(key, undefined, 'de')).toBe('Der Name ist vergeben')

    translations.add('en', { '@mavonengine/auth:error.taken': 'Pick another name' }, 'files')
    expect(translations.t(key, undefined, 'en')).toBe('Pick another name')
    translations.add('en', { '@mavonengine/auth:error.taken': 'From code' })
    expect(translations.t(key, undefined, 'en')).toBe('From code')

    translations.clear('files')
    expect(translations.t(key, undefined, 'de')).toBe('From code')
  })

  it('reports a missing key once per locale', () => {
    const translations = new Translations()
    const missing = vi.fn()
    translations.onMissing = missing

    translations.t('nope', undefined, 'de')
    translations.t('nope', undefined, 'de')
    translations.t('nope')

    expect(missing.mock.calls).toEqual([
      ['nope', 'de'],
      ['nope', 'en'],
    ])
  })

  it('refuses a locale that is no language tag', () => {
    expect(() => new Translations().add('english!', {})).toThrow('no locale')
  })
})
