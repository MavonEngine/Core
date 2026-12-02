import { describe, expect, it, vi } from 'vitest'
import { deliverPluginMessage, onPluginMessage, PLUGIN_MESSAGE } from '../../src/Plugins/devMessages'
import { devPluginContext } from '../../src/Plugins/DevPluginHost'

describe('plugin dev messages', () => {
  it('reach the handlers of that plugin and event only, until removed', () => {
    const imported = vi.fn()
    const other = vi.fn()
    const off = onPluginMessage('@x/forest', 'imported', imported)
    onPluginMessage('@x/rocks', 'imported', other)

    deliverPluginMessage({
      package: '@x/forest',
      event: 'imported',
      data: { id: 'oak' },
    })
    deliverPluginMessage({ package: '@x/forest', event: 'removed', data: {} })
    deliverPluginMessage('nonsense')
    expect(imported).toHaveBeenCalledExactlyOnceWith({ id: 'oak' })
    expect(other).not.toHaveBeenCalled()

    off()
    deliverPluginMessage({ package: '@x/forest', event: 'imported', data: {} })
    expect(imported).toHaveBeenCalledOnce()
  })

  it('keep going past a handler that throws', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = vi.fn()
    onPluginMessage('@x/broken', 'go', () => {
      throw new Error('boom')
    })
    onPluginMessage('@x/broken', 'go', after)
    deliverPluginMessage({ package: '@x/broken', event: 'go' })
    expect(after).toHaveBeenCalled()
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()
  })

  it('are sent by a dev entry\'s notify(), which does nothing without the dev server', () => {
    const send = vi.fn()
    const options = {
      projectRoot: '/p',
      clientRoot: '/p/client',
      publicDir: '/p/client/public',
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    devPluginContext({ ...options, send }, '@x/forest', {}).notify('imported', { id: 'oak' })
    expect(send).toHaveBeenCalledWith(PLUGIN_MESSAGE, {
      package: '@x/forest',
      event: 'imported',
      data: { id: 'oak' },
    })

    expect(() => devPluginContext(options, '@x/forest', {}).notify('imported')).not.toThrow()
  })
})
