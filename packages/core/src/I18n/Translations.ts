import { DEFAULT_LOCALE, localeChain, normalizeLocale } from './locale.js'

/**
 * The game's translations: its texts by key, per locale. One per game, `game.translations`, on the client and on the
 * server. Runs in the browser and in Node.
 *
 * A message is a string with `{name}` where a value goes, or its plural forms:
 *
 * ```json
 * {
 *   "menu": { "play": "Play", "greeting": "Hi {name}" },
 *   "coins": { "one": "{count} coin", "other": "{count} coins" }
 * }
 * ```
 *
 * `t('menu.greeting', { name })` and `t('coins', { count: 3 })` read them. Groups nest, with `.` between their keys.
 * A plugin's messages are keyed `<package>:<key>`, e.g. `@mavonengine/auth:error.usernameTaken`, which is how a
 * project changes them or adds a language to them.
 */

/** The values of a message's `{placeholders}`. `count` also picks the plural form */
export type MessageParams = Record<string, string | number | boolean | null | undefined>

/** A message with a form per plural category of the language (see `Intl.PluralRules`). `zero` is also used for 0 in languages without that category */
export interface PluralMessage {
  zero?: string
  one?: string
  two?: string
  few?: string
  many?: string
  other: string
}

export type Message = string | PluralMessage

/** Messages by key, in groups: what a `locales/<locale>.json` holds */
export interface MessageTree {
  [key: string]: Message | MessageTree
}

/**
 * Which messages win: what the game adds itself (`project`), then the project's `locales/` files (`files`), then the
 * defaults plugins ship (`defaults`)
 */
export type MessageLayer = 'project' | 'files' | 'defaults'

const LAYERS: MessageLayer[] = ['project', 'files', 'defaults']

const PLURAL_CATEGORIES = new Set([
  'zero',
  'one',
  'two',
  'few',
  'many',
  'other',
])
const PLACEHOLDER_RE = /\{(\w+)\}/g

/** The key of a plugin's message: `pluginMessageKey('@mavonengine/auth', 'error.usernameTaken')` */
export function pluginMessageKey(pkg: string, key: string): string {
  return `${pkg}:${key}`
}

function isPlural(value: unknown): value is PluralMessage {
  if (!value || typeof value !== 'object' || typeof (value as PluralMessage).other !== 'string')
    return false
  return Object.entries(value).every(([category, form]) => PLURAL_CATEGORIES.has(category) && typeof form === 'string')
}

/**
 * `tree` as one message per key, the groups' keys joined with `.`: `{ menu: { play } }` → `menu.play`. A group whose
 * key ends in `:` holds a plugin's messages: `{ '@mavonengine/auth:': { error: { … } } }`. What is no message is left out
 */
export function flattenMessages(tree: unknown, prefix = ''): Map<string, Message> {
  const messages = new Map<string, Message>()
  if (!tree || typeof tree !== 'object' || Array.isArray(tree))
    return messages

  for (const [name, value] of Object.entries(tree)) {
    const key = prefix === '' || prefix.endsWith(':')
      ? `${prefix}${name}`
      : `${prefix}.${name}`
    if (typeof value === 'string' || isPlural(value)) {
      messages.set(key, value)
      continue
    }
    for (const [nested, message] of flattenMessages(value, key))
      messages.set(nested, message)
  }
  return messages
}

const pluralRules = new Map<string, Intl.PluralRules>()

function pluralCategory(locale: string, count: number): Intl.LDMLPluralRule {
  let rules = pluralRules.get(locale)
  if (!rules) {
    try {
      rules = new Intl.PluralRules(locale)
    }
    catch {
      rules = new Intl.PluralRules(DEFAULT_LOCALE)
    }
    pluralRules.set(locale, rules)
  }
  return rules.select(count)
}

/**
 * `message` with its `{placeholders}` filled in from `params`, and for plural forms the one `params.count` takes in
 * `locale`. A placeholder without a value stays as it is
 */
export function formatMessage(message: Message, params: MessageParams = {}, locale = DEFAULT_LOCALE): string {
  let text: string
  if (typeof message === 'string') {
    text = message
  }
  else {
    const count = Number(params.count)
    text = (count === 0
      ? message.zero
      : undefined)
    ?? (Number.isFinite(count)
      ? message[pluralCategory(locale, count)]
      : undefined)
    ?? message.other
  }

  return text.replace(PLACEHOLDER_RE, (placeholder, name: string) => {
    const value = params[name]
    return value === undefined || value === null
      ? placeholder
      : String(value)
  })
}

export default class Translations {
  private layers: Record<MessageLayer, Map<string, Map<string, Message>>> = {
    project: new Map(),
    files: new Map(),
    defaults: new Map(),
  }

  private _fallback = DEFAULT_LOCALE
  private reported = new Set<string>()

  /**
   * Called once for every key that has no message in a locale nor in the fallback, e.g. to log it. `t()` returns the
   * key for those
   */
  onMissing?: (key: string, locale: string) => void

  /** The locale read when the wanted one has no message for a key: the language the game is written in. Default `en` */
  get fallback(): string {
    return this._fallback
  }

  set fallback(locale: string) {
    this._fallback = normalizeLocale(locale) ?? DEFAULT_LOCALE
  }

  /**
   * Add the messages of `locale`, over those it has already. `prefix` goes before every key, e.g. `<package>:` for a
   * plugin's. Throws for a `locale` that is no language tag
   */
  add(locale: string, messages: MessageTree, layer: MessageLayer = 'project', prefix = ''): void {
    const tag = normalizeLocale(locale)
    if (!tag)
      throw new Error(`"${locale}" is no locale: use a language tag like en, de or pt-BR`)

    const into = this.layers[layer]
    let existing = into.get(tag)
    if (!existing)
      into.set(tag, existing = new Map<string, Message>())
    for (const [key, message] of flattenMessages(messages, prefix))
      existing.set(key, message)
    this.reported.clear()
  }

  /** Forget the messages of a layer, e.g. those of the project's files before they are read again */
  clear(layer: MessageLayer): void {
    this.layers[layer].clear()
    this.reported.clear()
  }

  /** Every locale that has messages, sorted */
  get locales(): string[] {
    return [
      ...new Set(LAYERS.flatMap(layer => [
        ...this.layers[layer].keys(),
      ])),
    ].sort()
  }

  /** The message of `key` for `locale`: the most specific there is, then the fallback locale's. The project's before a plugin's */
  message(key: string, locale: string = this._fallback): { message: Message, locale: string } | undefined {
    for (const candidate of new Set([
      ...localeChain(locale),
      ...localeChain(this._fallback),
    ])) {
      for (const layer of LAYERS) {
        const message = this.layers[layer].get(candidate)?.get(key)
        if (message !== undefined)
          return { message, locale: candidate }
      }
    }
    return undefined
  }

  /** Whether `key` has a message for `locale`, counting the fallback locale's */
  has(key: string, locale?: string): boolean {
    return this.message(key, locale) !== undefined
  }

  /**
   * The text of `key` in `locale` (default the fallback locale), with `params` filled in. The key itself when it has
   * no message, so a missing translation shows where it is missing
   */
  t(key: string, params?: MessageParams, locale?: string): string {
    const wanted = (locale && normalizeLocale(locale)) || this._fallback
    const found = this.message(key, wanted)
    if (!found) {
      const id = `${wanted}\n${key}`
      if (this.onMissing && !this.reported.has(id)) {
        this.reported.add(id)
        this.onMissing(key, wanted)
      }
      return key
    }
    return formatMessage(found.message, params, found.locale)
  }
}
