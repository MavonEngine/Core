import { describe, expect, it, vi } from 'vitest'
import Sizes from '../../src/Utils/Sizes'

const resizeListeners: ((e: unknown) => void)[] = []
globalThis.window = {
  innerWidth: 0,
  innerHeight: 0,
  devicePixelRatio: 1,
  addEventListener: (_event: string, cb: (e: unknown) => void) => {
    resizeListeners.push(cb)
  },
  dispatchEvent: (event: { type: string }) => {
    if (event.type === 'resize') {
      resizeListeners.forEach(cb => cb(event))
    }
  },
} as never

describe('sizes', () => {
  it('updates on window resize and emits event', () => {
    const sizes = new Sizes()
    const listener = vi.fn()
    sizes.on('resize', listener)

    window.innerWidth = 400
    window.innerHeight = 300
    window.devicePixelRatio = 1.5
    window.dispatchEvent(new Event('resize'))

    expect(sizes.width).toBe(400)
    expect(sizes.height).toBe(300)
    expect(sizes.pixelRatio).toBe(1.5)
    expect(listener).toHaveBeenCalled()
  })
})

describe('following an element', () => {
  it('takes the element\'s size, ignores the window\'s, and goes back to it', () => {
    let observed: (() => void) | undefined
    const disconnect = vi.fn()
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        observed = callback
      }

      observe() {}
      disconnect = disconnect
    } as never
    const element = { clientWidth: 800, clientHeight: 568 } as HTMLElement
    const sizes = new Sizes()
    const listener = vi.fn()
    sizes.on('resize', listener)

    sizes.follow(element)
    expect([sizes.width, sizes.height]).toEqual([800, 568])

    // The window grows: the viewport is what counts
    window.innerWidth = 1920
    window.innerHeight = 1080
    window.dispatchEvent(new Event('resize'))
    expect([sizes.width, sizes.height]).toEqual([800, 568])

    // The panel is dragged
    Object.assign(element, { clientWidth: 600 })
    observed!()
    expect([sizes.width, sizes.height]).toEqual([600, 568])
    const calls = listener.mock.calls.length
    observed!()
    expect(listener).toHaveBeenCalledTimes(calls)

    sizes.follow()
    expect(disconnect).toHaveBeenCalled()
    expect([sizes.width, sizes.height]).toEqual([1920, 1080])
  })
})
