import { describe, expect, it } from 'vitest'
import { localeChain, negotiateLocale, normalizeLocale, parseAcceptLanguage } from '../../src/I18n/locale'

describe('locales', () => {
  it('normalizes language tags and refuses what is none', () => {
    expect(normalizeLocale('de')).toBe('de')
    expect(normalizeLocale('de_at')).toBe('de-AT')
    expect(normalizeLocale(' PT-br ')).toBe('pt-BR')
    expect(normalizeLocale('zh-hant-tw')).toBe('zh-Hant-TW')

    expect(normalizeLocale('')).toBeUndefined()
    expect(normalizeLocale('*')).toBeUndefined()
    expect(normalizeLocale('index')).toBeUndefined()
    expect(normalizeLocale('../etc/passwd')).toBeUndefined()
    expect(normalizeLocale(`de-${'x'.repeat(200)}`)).toBeUndefined()
    expect(normalizeLocale(42)).toBeUndefined()
  })

  it('falls back from the most specific tag', () => {
    expect(localeChain('zh-Hant-TW')).toEqual(['zh-Hant-TW', 'zh-Hant', 'zh'])
    expect(localeChain('en')).toEqual(['en'])
  })

  it('picks the first wanted language that is available', () => {
    expect(negotiateLocale(['fr', 'de-AT', 'en'], ['en', 'de'])).toBe('de')
    expect(negotiateLocale(['pt-BR'], ['pt-BR', 'pt'])).toBe('pt-BR')
    expect(negotiateLocale(['EN-us'], ['en'])).toBe('en')
  })

  it('takes a regional variant when only that is available', () => {
    expect(negotiateLocale(['pt'], ['en', 'pt-BR'])).toBe('pt-BR')
    expect(negotiateLocale(['pt-PT'], ['en', 'pt-BR'])).toBe('pt-BR')
  })

  it('has no pick when nothing matches', () => {
    expect(negotiateLocale(['ja', 'nonsense!', 7], ['en', 'de'])).toBeUndefined()
    expect(negotiateLocale([], ['en'])).toBeUndefined()
  })

  it('reads Accept-Language by quality, then order', () => {
    expect(parseAcceptLanguage('fr-CH, fr;q=0.9, en;q=0.8, de;q=0.7, *;q=0.5')).toEqual(['fr-CH', 'fr', 'en', 'de'])
    expect(parseAcceptLanguage('en;q=0.5, de')).toEqual(['de', 'en'])
    expect(parseAcceptLanguage('de;q=0, en')).toEqual(['en'])
    expect(parseAcceptLanguage(undefined)).toEqual([])
    expect(parseAcceptLanguage('<script>, ;;;')).toEqual([])
  })
})
