// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { addConsoleEntry, clearConsole, formatConsoleArgs, getConsoleEntries, installConsoleCapture } from '../../../src/Editor/Console/consoleCapture'
import ConsolePanel, { parseCssText } from '../../../src/Editor/UI/Console/ConsolePanel'

vi.mock('../../../src/Editor/UI/Console/ConsolePanel.module.css', () => ({
  default: new Proxy({}, {
    get: (_, key) => String(key),
  }),
}))

async function flush() {
  await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

describe('formatConsoleArgs', () => {
  it('substitutes format directives like the browser', () => {
    const text = formatConsoleArgs([
      '%s has %d items (%f%%)',
      'list',
      3.7,
      1.5,
    ]).map(s => s.text).join('')
    expect(text).toBe('list has 3 items (1.5%)')
  })

  it('applies %c styles to the text after them', () => {
    const segments = formatConsoleArgs(['%c ERROR %c boom', 'color: red', 'color: blue'])
    expect(segments).toEqual([
      { text: ' ERROR ', style: 'color: red', value: false },
      { text: ' boom', style: 'color: blue', value: false },
    ])
  })

  it('appends extra arguments and describes objects', () => {
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    const text = formatConsoleArgs([
      'loaded',
      [1, 'two'],
      circular,
    ]).map(s => s.text).join('')
    expect(text).toBe('loaded [1, "two"] {a: 1, self: [Circular]}')
  })

  it('keeps directives without an argument as they are', () => {
    expect(formatConsoleArgs(['100%s']).map(s => s.text).join('')).toBe('100%s')
  })
})

describe('parseCssText', () => {
  it('keeps text styles and drops the rest', () => {
    expect(parseCssText('color: #fff; background-color: red; position: fixed; background: url(x)')).toEqual({
      color: '#fff',
      backgroundColor: 'red',
    })
  })
})

describe('consoleCapture', () => {
  afterEach(() => clearConsole())

  it('records console calls and still logs them', () => {
    const original = vi.fn()
    const saved = console.warn
    console.warn = original
    installConsoleCapture()
    console.warn('careful', 1)
    expect(original).toHaveBeenCalledWith('careful', 1)
    expect(getConsoleEntries().at(-1)).toMatchObject({
      level: 'warn',
      args: ['careful', 1],
      count: 1,
    })
    console.warn = saved
  })

  it('groups repeats', () => {
    addConsoleEntry('log', ['tick'])
    addConsoleEntry('log', ['tick'])
    expect(getConsoleEntries()).toHaveLength(1)
    expect(getConsoleEntries()[0].count).toBe(2)
  })
})

describe('consolePanel', () => {
  afterEach(() => {
    cleanup()
    clearConsole()
  })

  it('shows messages and filters them by level and text', async () => {
    render(<ConsolePanel />)
    addConsoleEntry('log', ['hello %s', 'world'])
    addConsoleEntry('error', ['it broke'])
    await flush()

    expect(screen.getByText('world')).toBeTruthy()
    expect(screen.getByText('it broke')).toBeTruthy()

    fireEvent.click(screen.getByLabelText(/Errors/))
    expect(screen.queryByText('it broke')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('Filter'), {
      target: { value: 'nothing' },
    })
    expect(screen.getByText('No messages match the filter')).toBeTruthy()
  })

  it('clears', async () => {
    addConsoleEntry('info', ['note'])
    render(<ConsolePanel />)
    fireEvent.click(screen.getByText('Clear'))
    await flush()
    expect(screen.getByText('Nothing logged yet')).toBeTruthy()
  })
})
