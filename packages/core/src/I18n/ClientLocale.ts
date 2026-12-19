import type { ProjectLocales } from './locale.js'
import type Translations from './Translations.js'
import type { MessageTree } from './Translations.js'
import { localeChain, LOCALES_DIR, negotiateLocale, normalizeLocale } from './locale.js'

/** Where the language the player picked is kept in the browser */
export const LOCALE_STORAGE_KEY = 'mavonengine.locale'

export interface ClientLocaleOptions {
  translations: Translations
  /** The project's locale files, when it has any */
  project?: ProjectLocales
  /** The languages the player's browser asks for, most wanted first. Default `navigator.languages` */
  preferred?: readonly string[]
  /** Fetch the messages of a locale file. Default `/locales/<locale>.json` */
  fetchMessages?(locale: string): Promise<MessageTree>
  /** Told what couldn't be loaded */
  onError?(message: string): void
}

function stored(): string | undefined {
  try {
    return normalizeLocale(localStorage.getItem(LOCALE_STORAGE_KEY))
  }
  catch {
    // Storage blocked, e.g. in a private window
    return undefined
  }
}

function store(locale: string | undefined) {
  try {
    if (locale)
      localStorage.setItem(LOCALE_STORAGE_KEY, locale)
    else
      localStorage.removeItem(LOCALE_STORAGE_KEY)
  }
  catch {
    // Not kept: the browser's language is used again next time
  }
}

async function fetchLocaleFile(locale: string): Promise<MessageTree> {
  const url = `/${LOCALES_DIR}/${locale}.json`
  const response = await fetch(url, { cache: 'no-cache' })
  if (!response.ok)
    throw new Error(`${url}: ${response.status} ${response.statusText}`)
  return await response.json() as MessageTree
}

/**
 * Which language the game runs in on this client, and the loading of the project's messages for it. The game's
 * `locale`, `setLocale()` and `localesReady` are this.
 */
export default class ClientLocale {
  private translations: Translations
  private project?: ProjectLocales
  private preferred: readonly string[]
  private fetchMessages: (locale: string) => Promise<MessageTree>
  private onError?: (message: string) => void
  /** Locale files asked for, by locale: each is fetched once */
  private loading = new Map<string, Promise<void>>()
  private _locale: string
  /** The last `use()`, so an earlier one that loads longer doesn't win */
  private latest = 0

  constructor(options: ClientLocaleOptions) {
    this.translations = options.translations
    this.project = options.project
    this.fetchMessages = options.fetchMessages ?? fetchLocaleFile
    this.onError = options.onError
    this.preferred = options.preferred ?? (typeof navigator === 'undefined'
      ? []
      : navigator.languages ?? [navigator.language])
    if (this.project)
      this.translations.fallback = this.project.default
    this._locale = this.pick()
  }

  /** The language in use */
  get locale(): string {
    return this._locale
  }

  /** The languages the game has messages in: the project's files and what was added in code or by plugins */
  get available(): string[] {
    return [
      ...new Set([
        ...(this.project?.available ?? []),
        ...this.translations.locales,
        this.translations.fallback,
      ]),
    ].sort()
  }

  /** What the player picked before, else the best for their browser, else the game's default locale */
  pick(): string {
    const picked = stored()
    return negotiateLocale(picked
      ? [picked, ...this.preferred]
      : this.preferred, this.available) ?? this.translations.fallback
  }

  /**
   * Switch to `locale`, or the closest the game has (`de-AT` → `de`), and load its messages. With `remember` it is
   * kept for the player's next visit. Resolves with the locale in use once its messages are there; a locale that is
   * no language tag rejects
   */
  async use(locale: string, remember = false): Promise<string> {
    const wanted = normalizeLocale(locale)
    if (!wanted)
      throw new Error(`"${locale}" is no locale: use a language tag like en, de or pt-BR`)

    const next = negotiateLocale([wanted], this.available) ?? wanted
    if (remember)
      store(next)
    const turn = ++this.latest
    await this.load(next)
    if (turn === this.latest)
      this._locale = next
    return this._locale
  }

  /** Forget what the player picked: back to the browser's language. Resolves like `use()` */
  reset(): Promise<string> {
    store(undefined)
    return this.use(this.pick())
  }

  /** Load the project's messages for `locale` and for the default locale it falls back to */
  load(locale = this._locale): Promise<void> {
    const files = new Set(this.project?.available)
    const wanted = [
      ...localeChain(locale),
      ...localeChain(this.translations.fallback),
    ].filter(candidate => files.has(candidate))
    return Promise.all([
      ...new Set(wanted),
    ].map(candidate => this.loadFile(candidate))).then(() => {})
  }

  private loadFile(locale: string): Promise<void> {
    let loading = this.loading.get(locale)
    if (!loading) {
      loading = this.fetchMessages(locale).then(
        messages => this.translations.add(locale, messages, 'files'),
        // Not kept, so the next switch to it tries again
        (err: unknown) => {
          this.loading.delete(locale)
          this.onError?.(`Could not load the translations for ${locale}: ${(err as Error)?.message ?? err}`)
        },
      )
      this.loading.set(locale, loading)
    }
    return loading
  }
}
