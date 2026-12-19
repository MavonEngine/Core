import type { ProjectLocales } from './locale.js'
import type Translations from './Translations.js'
import type { MessageTree } from './Translations.js'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_LOCALE, LOCALES_DIR, normalizeLocale } from './locale.js'

/**
 * Node only: the project's translations, `locales/<locale>.json` in its root. For the server and the dev server.
 */

const JSON_EXT = '.json'

/** `<root>/locales` */
export function localesDir(root: string): string {
  return join(root, LOCALES_DIR)
}

export interface LocaleFile {
  /** The locale as the engine keys it, e.g. `pt-BR` */
  locale: string
  /** The file's name, e.g. `pt-BR.json` */
  file: string
  /** Absolute path */
  path: string
}

/** The project's locale files, sorted. Files whose name is no locale are left out */
export function localeFiles(root: string): LocaleFile[] {
  const dir = localesDir(root)
  if (!existsSync(dir))
    return []

  const files: LocaleFile[] = []
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(JSON_EXT))
      continue
    const locale = normalizeLocale(file.slice(0, -JSON_EXT.length))
    const path = join(dir, file)
    // Named as the client asks for it: `de-AT.json`, not `de_at.json`
    if (locale && `${locale}${JSON_EXT}` === file && statSync(path).isFile())
      files.push({ locale, file, path })
  }
  return files
}

/** The messages of a locale file. Throws when it is no JSON object */
export function readLocaleFile(path: string): MessageTree {
  let json: unknown
  try {
    json = JSON.parse(readFileSync(path, 'utf8'))
  }
  catch (err) {
    throw new Error(`${path} is not valid JSON: ${(err as Error).message}`)
  }
  if (!json || typeof json !== 'object' || Array.isArray(json))
    throw new Error(`${path} must hold a JSON object of messages`)
  return json as MessageTree
}

/** What the client is told of the project's locales, see `Game.useLocales()` */
export function projectLocales(root: string, defaultLocale: unknown): ProjectLocales {
  return {
    default: normalizeLocale(defaultLocale) ?? DEFAULT_LOCALE,
    available: localeFiles(root).map(file => file.locale),
  }
}

/** Changes when a locale file was added, removed or written: to read them again only then */
export function localesSignature(root: string): string {
  return localeFiles(root).map((file) => {
    const stat = statSync(file.path)
    return `${file.file}:${stat.mtimeMs}:${stat.size}`
  }).join('|')
}

/**
 * Read the project's locale files into `translations`, in place of those it had read before. A file that can't be
 * read is left out and reported to `warn`. Returns the locales read
 */
export function loadProjectLocales(root: string, translations: Translations, warn?: (message: string) => void): string[] {
  translations.clear('files')
  const loaded: string[] = []
  for (const file of localeFiles(root)) {
    try {
      translations.add(file.locale, readLocaleFile(file.path), 'files')
      loaded.push(file.locale)
    }
    catch (err) {
      warn?.(`Translations: ${(err as Error).message}`)
    }
  }
  return loaded
}
