/*
 * Types for JSON the engine reads: project files people edit, and what comes over the network. Parsed JSON is
 * `unknown` until it is checked, so check what a value is before using it, or describe the file with a type here.
 */

/** A JSON object: `typeof value === 'object'`, not null and not an array */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The fields of a package.json the engine and its tools read. People edit these files, so this says what a field
 * should be, not what it is: check one before relying on it where a wrong type would do harm.
 */
export interface PackageJson {
  name?: string
  version?: string
  bin?: string | Record<string, string>
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  engines?: Record<string, string>
  /** A plugin's manifest, or an engine range: see `PluginManifest` and `engineRangeOf()` */
  mavonengine?: unknown
  [key: string]: unknown
}

/** `JSON.parse()` of a package.json */
export function parsePackageJson(text: string): PackageJson {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value))
    throw new Error('package.json must be a JSON object')
  return value
}

/** Whether `value` is one of `options`, e.g. a mode read from a saved file */
export function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return (options as readonly unknown[]).includes(value)
}
