import type { CSSProperties } from 'react'
import type { ConsoleEntry, ConsoleLevel } from '../../Console/consoleCapture'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { clearConsole, consoleEntryText, formatConsoleArgs, getConsoleEntries, subscribeConsole } from '../../Console/consoleCapture'
import { rendererWebGLContext, startWebGLErrorChecks, stopWebGLErrorChecks, subscribeWebGLErrorChecks, webGLErrorChecksOn } from '../../Console/webglErrors'
import styles from './ConsolePanel.module.css'

const LEVELS: { level: ConsoleLevel, label: string }[] = [
  { level: 'error', label: 'Errors' },
  { level: 'warn', label: 'Warnings' },
  { level: 'info', label: 'Info' },
  { level: 'log', label: 'Logs' },
  { level: 'debug', label: 'Debug' },
]

/** `%c` styles a log sets, limited to the ones that only change how text looks */
const ALLOWED_STYLES = new Set([
  'color',
  'background',
  'background-color',
  'font-weight',
  'font-style',
  'text-decoration',
  'padding',
  'border-radius',
  'border',
  'margin',
  'margin-left',
  'margin-right',
])

export function parseCssText(css: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const declaration of css.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon < 0)
      continue
    const property = declaration.slice(0, colon).trim().toLowerCase()
    const value = declaration.slice(colon + 1).trim()
    if (!ALLOWED_STYLES.has(property) || !value || /url\(|expression/i.test(value))
      continue
    style[property.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value
  }
  return style as CSSProperties
}

function formatTime(time: number) {
  const date = new Date(time)
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

function Row({ entry }: { entry: ConsoleEntry }) {
  const segments = useMemo(() => formatConsoleArgs(entry.args), [entry.args])
  return (
    <div className={`${styles.row} ${styles[entry.level]}`} data-level={entry.level}>
      <span className={styles.time}>{formatTime(entry.time)}</span>
      {entry.count > 1 && <span className={styles.count}>{entry.count}</span>}
      <span className={styles.message}>
        {segments.map((segment, i) => (
          <span
            key={i}
            className={segment.value ? styles.value : undefined}
            style={segment.style
              ? parseCssText(segment.style)
              : undefined}
          >
            {segment.text}
          </span>
        ))}
        {entry.stack && <span className={styles.stack}>{`\n${entry.stack}`}</span>}
      </span>
    </div>
  )
}

/** What the game logged to the browser's console, as it logged it */
export default function ConsolePanel() {
  const entries = useSyncExternalStore(subscribeConsole, getConsoleEntries)
  const [hidden, setHidden] = useState<Set<ConsoleLevel>>(() => new Set())
  const [search, setSearch] = useState('')
  const webGLChecks = useSyncExternalStore(subscribeWebGLErrorChecks, webGLErrorChecksOn)
  const gl = rendererWebGLContext()
  const listRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return entries.filter(entry => !hidden.has(entry.level)
      && (!needle || consoleEntryText(entry).toLowerCase().includes(needle)))
  }, [entries, hidden, search])

  const counts = useMemo(() => {
    const result: Record<ConsoleLevel, number> = {
      log: 0,
      info: 0,
      warn: 0,
      error: 0,
      debug: 0,
    }
    for (const entry of entries)
      result[entry.level] += entry.count
    return result
  }, [entries])

  // Follow new messages, unless scrolled up to read older ones
  useLayoutEffect(() => {
    const list = listRef.current
    if (list && stickToBottom.current)
      list.scrollTop = list.scrollHeight
  }, [shown])

  useEffect(() => {
    const list = listRef.current
    if (list)
      list.scrollTop = list.scrollHeight
  }, [])

  const toggle = (level: ConsoleLevel) => {
    setHidden((current) => {
      const next = new Set(current)
      if (next.has(level))
        next.delete(level)
      else
        next.add(level)
      return next
    })
  }

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <button onClick={clearConsole} title="Clear console">Clear</button>
        <input
          type="search"
          placeholder="Filter"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        {LEVELS.map(({ level, label }) => (
          <label key={level}>
            <input type="checkbox" checked={!hidden.has(level)} onChange={() => toggle(level)} />
            {label}
            <span className={styles.levelCount}>{counts[level]}</span>
          </label>
        ))}
        <span className={styles.spacer} />
        <label
          title={gl
            ? 'The browser shows WebGL errors only in DevTools. This asks WebGL for them after every draw call, which slows each frame down'
            : 'The renderer runs on WebGPU: its errors show here already'}
        >
          <input
            type="checkbox"
            disabled={!gl}
            checked={webGLChecks}
            onChange={event => event.target.checked && gl
              ? startWebGLErrorChecks(gl)
              : stopWebGLErrorChecks()}
          />
          Catch WebGL errors
        </label>
      </div>
      <div
        ref={listRef}
        className={styles.list}
        role="log"
        onScroll={(event) => {
          const list = event.currentTarget
          stickToBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight < 8
        }}
      >
        {shown.length === 0
          ? <div className={styles.empty}>{entries.length ? 'No messages match the filter' : 'Nothing logged yet'}</div>
          : shown.map(entry => <Row key={entry.id} entry={entry} />)}
      </div>
    </div>
  )
}
