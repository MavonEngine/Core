export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'

export interface ConsoleEntry {
  id: number
  level: ConsoleLevel
  /** `Date.now()` of the first time it was logged */
  time: number
  /** What was passed to `console[level]()`, untouched, so it formats like the browser's console */
  args: unknown[]
  /** Logged this many times in a row */
  count: number
  /** Where an uncaught error or rejection came from */
  stack?: string
}

const LEVELS: ConsoleLevel[] = [
  'log',
  'info',
  'warn',
  'error',
  'debug',
]
export const MAX_ENTRIES = 2000

let entries: ConsoleEntry[] = []
let nextId = 1
let installed = false
let scheduled = false
const listeners = new Set<() => void>()

/** Listeners hear about it a frame later: a log during a React render must not set state in that render */
function notify() {
  if (scheduled)
    return
  scheduled = true
  setTimeout(() => {
    scheduled = false
    listeners.forEach(listener => listener())
  }, 0)
}

function sameArgs(a: unknown[], b: unknown[]) {
  return a.length === b.length && a.every((arg, i) => Object.is(arg, b[i]) || (typeof arg === 'string' && arg === b[i]))
}

export function addConsoleEntry(level: ConsoleLevel, args: unknown[], stack?: string): void {
  const last = entries[entries.length - 1]
  if (last && last.level === level && last.stack === stack && sameArgs(last.args, args)) {
    entries = [
      ...entries.slice(0, -1),
      { ...last, count: last.count + 1 },
    ]
  }
  else {
    entries = [
      ...entries,
      {
        id: nextId++,
        level,
        time: Date.now(),
        args,
        count: 1,
        stack,
      },
    ]
    if (entries.length > MAX_ENTRIES)
      entries = entries.slice(entries.length - MAX_ENTRIES)
  }
  notify()
}

/**
 * Copies everything logged to the browser's console into the editor's Console panel, and still logs it there.
 * Idempotent: installed as soon as the editor is imported, so the game's boot messages are kept too.
 */
export function installConsoleCapture(): void {
  if (installed || typeof window === 'undefined')
    return
  installed = true

  /* eslint-disable no-console -- wraps every console method, the point of the Console panel */
  for (const level of LEVELS) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      original(...args)
      try {
        addConsoleEntry(level, args)
      }
      catch {
        // Never let the panel break logging
      }
    }
  }
  /* eslint-enable no-console */

  window.addEventListener('error', (event) => {
    const error = event.error as Error | undefined
    addConsoleEntry('error', [`Uncaught ${error?.name
      ? `${error.name}: `
      : ''}${error?.message ?? event.message}`], error?.stack ?? (event.filename
      ? `${event.filename}:${event.lineno}:${event.colno}`
      : undefined))
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason as unknown
    if (reason instanceof Error)
      addConsoleEntry('error', [`Uncaught (in promise) ${reason.name}: ${reason.message}`], reason.stack)
    else
      addConsoleEntry('error', ['Uncaught (in promise)', reason])
  })
}

export function clearConsole(): void {
  entries = []
  notify()
}

export function getConsoleEntries(): ConsoleEntry[] {
  return entries
}

export function subscribeConsole(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export interface ConsoleSegment {
  text: string
  /** From a `%c` directive */
  style?: string
  /** An object or array, shown in the mono "value" color */
  value?: boolean
}

function describe(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (typeof value === 'string') {
    return depth === 0
      ? value
      : JSON.stringify(value)
  }
  if (typeof value === 'bigint')
    return `${value}n`
  if (typeof value === 'symbol' || typeof value === 'number' || typeof value === 'boolean' || value === undefined || value === null)
    return String(value)
  if (typeof value === 'function')
    return `ƒ ${value.name || 'anonymous'}()`
  if (value instanceof Error)
    return value.stack ?? `${value.name}: ${value.message}`
  if (typeof Element !== 'undefined' && value instanceof Element) {
    return `<${value.tagName.toLowerCase()}${value.id
      ? `#${value.id}`
      : ''}>`
  }

  const object = value as object
  if (seen.has(object))
    return '[Circular]'
  seen.add(object)
  try {
    if (depth >= 3) {
      return Array.isArray(object)
        ? `Array(${object.length})`
        : `${object.constructor?.name ?? 'Object'} {…}`
    }
    if (Array.isArray(object)) {
      const items = object.slice(0, 100).map(item => describe(item, depth + 1, seen))
      return `[${items.join(', ')}${object.length > 100
        ? `, … ${object.length - 100} more`
        : ''}]`
    }
    if (object instanceof Map)
      return `Map(${object.size}) {${[...object].slice(0, 50).map(([k, v]) => `${describe(k, depth + 1, seen)} => ${describe(v, depth + 1, seen)}`).join(', ')}}`
    if (object instanceof Set)
      return `Set(${object.size}) {${[...object].slice(0, 50).map(v => describe(v, depth + 1, seen)).join(', ')}}`
    if (object instanceof Date)
      return object.toISOString()
    const name = object.constructor && object.constructor !== Object
      ? `${object.constructor.name} `
      : ''
    const keys = Object.keys(object)
    const fields = keys.slice(0, 50).map((key) => {
      let field: unknown
      try {
        field = (object as Record<string, unknown>)[key]
      }
      catch {
        field = '(…)'
      }
      return `${key}: ${describe(field, depth + 1, seen)}`
    })
    return `${name}{${fields.join(', ')}${keys.length > 50
      ? ', …'
      : ''}}`
  }
  finally {
    seen.delete(object)
  }
}

/** Formats the arguments of a console call the way the browser does: `%s %d %i %f %o %O %c` in the first string, the rest after it */
export function formatConsoleArgs(args: unknown[]): ConsoleSegment[] {
  const segments: ConsoleSegment[] = []
  let rest = args
  let style: string | undefined

  const push = (text: string, value = false) => {
    if (text)
      segments.push({ text, style, value })
  }

  if (typeof args[0] === 'string') {
    const format = args[0]
    rest = args.slice(1)
    let last = 0
    const pattern = /%([sdifoOc%])/g
    for (let match = pattern.exec(format); match; match = pattern.exec(format)) {
      const directive = match[1]
      if (directive !== '%' && rest.length === 0)
        continue
      push(format.slice(last, match.index))
      last = pattern.lastIndex
      if (directive === '%') {
        push('%')
        continue
      }
      const arg = rest[0]
      rest = rest.slice(1)
      switch (directive) {
        case 'c':
          style = String(arg)
          break
        case 's':
          push(typeof arg === 'string'
            ? arg
            : describe(arg, 1))
          break
        case 'd':
        case 'i':
          push(String(typeof arg === 'symbol'
            ? Number.NaN
            : Math.trunc(Number(arg))))
          break
        case 'f':
          push(String(typeof arg === 'symbol'
            ? Number.NaN
            : Number(arg)))
          break
        default:
          push(describe(arg, 1), true)
      }
    }
    push(format.slice(last))
  }

  style = undefined
  for (const arg of rest) {
    if (segments.length)
      segments.push({ text: ' ' })
    push(describe(arg), typeof arg === 'object' && arg !== null)
  }
  return segments
}

/** The entry as plain text, for the search box and copying */
export function consoleEntryText(entry: ConsoleEntry): string {
  return formatConsoleArgs(entry.args).map(segment => segment.text).join('') + (entry.stack
    ? `\n${entry.stack}`
    : '')
}
