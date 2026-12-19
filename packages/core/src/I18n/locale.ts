/**
 * Locales: the language tags translations are kept under, like `en`, `de` or `pt-BR` (BCP 47).
 * Runs in the browser and in Node.
 */

/** The language a game is written in, and falls back to, unless it sets `defaultLocale` in mavonengine.json */
export const DEFAULT_LOCALE = 'en'

/** Where a project keeps its translations: `locales/<locale>.json` in its root, served and shipped at `/locales/` */
export const LOCALES_DIR = 'locales'

/** What the client knows of the project's `locales/` before it loads any: `Game.useLocales()` */
export interface ProjectLocales {
  /** The game's `defaultLocale` */
  default: string
  /** The locales the project has a file for */
  available: string[]
}

const UNDERSCORES_RE = /_/g
// A language, then up to three subtags (script, region, variant). Short enough for a tag a client sends
const LOCALE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i

/**
 * A locale as the engine keys it, e.g. `de_at` → `de-AT`. Undefined for what is no language tag: check what a client
 * or a file name says with it
 */
export function normalizeLocale(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const tag = value.trim().replace(UNDERSCORES_RE, '-')
  if (!LOCALE_RE.test(tag))
    return undefined
  try {
    return Intl.getCanonicalLocales(tag)[0]
  }
  catch {
    return undefined
  }
}

/** The locale and what it falls back to, most specific first: `zh-Hant-TW` → `zh-Hant-TW`, `zh-Hant`, `zh` */
export function localeChain(locale: string): string[] {
  const parts = locale.split('-')
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('-'))
}

/**
 * The best of `available` for someone who wants `wanted`, their languages in order of preference: the first that is
 * available, as it is or less specific (`de-AT` → `de`), else a more specific one of the same language (`de` →
 * `de-DE`). Undefined when none of them is
 */
export function negotiateLocale(wanted: readonly unknown[], available: Iterable<string>): string | undefined {
  const have = new Map<string, string>()
  for (const locale of available)
    have.set(locale.toLowerCase(), locale)

  for (const want of wanted) {
    const locale = normalizeLocale(want)
    if (!locale)
      continue
    for (const candidate of localeChain(locale)) {
      const match = have.get(candidate.toLowerCase())
      if (match)
        return match
    }
    const language = `${locale.split('-')[0].toLowerCase()}-`
    for (const [key, match] of have) {
      if (key.startsWith(language))
        return match
    }
  }
  return undefined
}

const MAX_ACCEPTED = 16

/**
 * The languages of an `Accept-Language` header, most wanted first: `fr-CH, fr;q=0.9, en;q=0.8` → `fr-CH`, `fr`, `en`.
 * Leaves out `*` and what is no language tag
 */
export function parseAcceptLanguage(header: unknown): string[] {
  if (typeof header !== 'string')
    return []

  const entries = header.split(',').slice(0, MAX_ACCEPTED).map((part, index) => {
    const [tag, ...params] = part.split(';')
    const q = params.map(param => param.trim()).find(param => param.startsWith('q='))
    const quality = q === undefined
      ? 1
      : Number(q.slice(2))
    return {
      locale: normalizeLocale(tag),
      quality,
      index,
    }
  })
  return entries
    .filter(entry => entry.locale && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index)
    .map(entry => entry.locale!)
}
