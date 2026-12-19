import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadProjectLocales, localeFiles, localesSignature, projectLocales } from '../../src/I18n/files'
import Translations from '../../src/I18n/Translations'

let root: string

function locale(file: string, content: unknown) {
  mkdirSync(join(root, 'locales'), { recursive: true })
  writeFileSync(join(root, 'locales', file), typeof content === 'string'
    ? content
    : JSON.stringify(content))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mavonengine-locales-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('a project\'s locale files', () => {
  it('has none without a locales directory', () => {
    expect(localeFiles(root)).toEqual([])
    expect(projectLocales(root, undefined)).toEqual({ default: 'en', available: [] })
  })

  it('lists the files named after a locale', () => {
    locale('en.json', {})
    locale('pt-BR.json', {})
    locale('de_at.json', {})
    locale('index.json', {})
    locale('notes.txt', 'hi')

    expect(localeFiles(root).map(file => file.locale)).toEqual(['en', 'pt-BR'])
    expect(projectLocales(root, 'pt_br')).toEqual({
      default: 'pt-BR',
      available: ['en', 'pt-BR'],
    })
    expect(projectLocales(root, 'nonsense!').default).toBe('en')
  })

  it('reads them into the translations, leaving out a broken one', () => {
    locale('en.json', {
      menu: { play: 'Play' },
    })
    locale('de.json', {
      menu: { play: 'Spielen' },
    })
    locale('fr.json', '{ not json')
    locale('it.json', '[]')
    const translations = new Translations()
    translations.add('en', { kept: 'Added in code' })
    const warn = vi.fn()

    expect(loadProjectLocales(root, translations, warn)).toEqual(['de', 'en'])

    expect(translations.t('menu.play', undefined, 'de')).toBe('Spielen')
    expect(translations.t('kept')).toBe('Added in code')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0][0]).toContain('fr.json')
  })

  it('forgets what a file no longer says when read again', () => {
    locale('en.json', { a: 'A', b: 'B' })
    const translations = new Translations()
    loadProjectLocales(root, translations)
    const before = localesSignature(root)

    // Not the same length as before: written in the same millisecond, only its size tells the file changed
    locale('en.json', { a: 'A changed', c: 'C' })
    loadProjectLocales(root, translations)

    expect(translations.t('a')).toBe('A changed')
    expect(translations.t('b')).toBe('b')
    expect(localesSignature(root)).not.toBe(before)
  })
})
