// @vitest-environment jsdom
import type { MessageTree } from '../../src/I18n/Translations'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ClientLocale, { LOCALE_STORAGE_KEY } from '../../src/I18n/ClientLocale'
import Translations from '../../src/I18n/Translations'

const FILES: Record<string, MessageTree> = {
  'en': { hello: 'Hello', only: 'English only' },
  'de': { hello: 'Hallo' },
  'de-AT': { hello: 'Servus' },
}

function client(preferred: string[], options: { available?: string[], default?: string } = {}) {
  const translations = new Translations()
  const fetchMessages = vi.fn(async (locale: string) => {
    if (!FILES[locale])
      throw new Error('404')
    return FILES[locale]
  })
  const onError = vi.fn()
  const locale = new ClientLocale({
    translations,
    project: { default: options.default ?? 'en', available: options.available ?? ['de', 'de-AT', 'en'] },
    preferred,
    fetchMessages,
    onError,
  })
  return {
    translations,
    fetchMessages,
    onError,
    locale,
  }
}

describe('the client\'s locale', () => {
  beforeEach(() => localStorage.clear())

  it('starts in the best language for the browser, else the game\'s default', () => {
    expect(client(['fr', 'de-CH', 'en']).locale.locale).toBe('de')
    expect(client(['ja']).locale.locale).toBe('en')
    expect(client(['ja'], { default: 'de' }).locale.locale).toBe('de')
  })

  it('loads the locale\'s files and those it falls back to, each once', async () => {
    const { locale, translations, fetchMessages } = client(['en'])

    expect(await locale.use('de-AT')).toBe('de-AT')

    expect(fetchMessages.mock.calls.map(call => call[0]).sort()).toEqual(['de', 'de-AT', 'en'])
    expect(translations.t('hello', undefined, locale.locale)).toBe('Servus')
    expect(translations.t('only', undefined, locale.locale)).toBe('English only')

    await locale.use('de')
    expect(fetchMessages).toHaveBeenCalledTimes(3)
    expect(locale.locale).toBe('de')
  })

  it('takes the closest language the game has', async () => {
    const { locale } = client(['en'])
    expect(await locale.use('de_ch')).toBe('de')
    await expect(locale.use('not a locale')).rejects.toThrow('no locale')
  })

  it('remembers what the player picked', async () => {
    const first = client(['en'])
    await first.locale.use('de', true)
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('de')

    expect(client(['en']).locale.locale).toBe('de')

    await first.locale.reset()
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
    expect(first.locale.locale).toBe('en')
  })

  it('reports a file that can\'t be loaded and tries it again next time', async () => {
    const { locale, fetchMessages, onError } = client(['en'], {
      available: ['en', 'fr'],
    })

    expect(await locale.use('fr')).toBe('fr')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toContain('fr')

    await locale.use('fr')
    expect(fetchMessages.mock.calls.filter(call => call[0] === 'fr')).toHaveLength(2)
  })

  it('keeps the last switch when an earlier one loads longer', async () => {
    const translations = new Translations()
    const resolvers: Record<string, () => void> = {}
    const locale = new ClientLocale({
      translations,
      project: {
        default: 'en',
        available: ['de', 'en', 'fr'],
      },
      preferred: ['en'],
      fetchMessages: name => new Promise((resolve) => {
        resolvers[name] = () => resolve({})
      }),
    })

    const slow = locale.use('de')
    const fast = locale.use('fr')
    resolvers.en()
    resolvers.fr()
    await fast
    resolvers.de()
    await slow

    expect(locale.locale).toBe('fr')
  })

  it('counts the languages plugins and code added', () => {
    const { locale, translations } = client(['en'], { available: [] })
    translations.add('es', { hello: 'Hola' }, 'defaults')
    expect(locale.available).toEqual(['en', 'es'])
    expect(locale.pick()).toBe('en')
  })
})
