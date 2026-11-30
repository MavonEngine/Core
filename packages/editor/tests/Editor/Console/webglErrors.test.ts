// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearConsole, getConsoleEntries } from '../../../src/Editor/Console/consoleCapture'
import { rendererWebGLContext, startWebGLErrorChecks, stopWebGLErrorChecks, webGLErrorChecksOn } from '../../../src/Editor/Console/webglErrors'

const INVALID_OPERATION = 0x0502

class FakeGL {
  NO_ERROR = 0
  queued: number[] = []
  drawn = vi.fn()

  getError() {
    return this.queued.shift() ?? 0
  }

  drawArraysInstanced(...args: unknown[]) {
    this.drawn(...args)
  }
}

function fakeGL() {
  return new FakeGL() as FakeGL & WebGL2RenderingContext
}

describe('webGL error checks', () => {
  afterEach(() => {
    stopWebGLErrorChecks()
    clearConsole()
  })

  it('logs what getError() reports after a draw call, with its arguments', () => {
    const gl = fakeGL()
    startWebGLErrorChecks(gl)
    expect(webGLErrorChecksOn()).toBe(true)

    gl.drawn.mockImplementation(() => gl.queued.push(INVALID_OPERATION))
    gl.drawArraysInstanced(4, 0, 36, 100)

    expect(gl.drawn).toHaveBeenCalledWith(4, 0, 36, 100)
    expect(getConsoleEntries().at(-1)).toMatchObject({
      level: 'warn',
      args: ['WebGL: INVALID_OPERATION: drawArraysInstanced(mode=TRIANGLES, first=0, count=36, instanceCount=100)'],
    })
  })

  it('tells errors from earlier calls apart', () => {
    const gl = fakeGL()
    startWebGLErrorChecks(gl)
    gl.queued.push(0x0501)
    gl.drawArraysInstanced(4, 0, 3, 1)
    expect(getConsoleEntries().at(-1)?.args[0]).toBe('WebGL: INVALID_VALUE: before drawArraysInstanced(mode=TRIANGLES, first=0, count=3, instanceCount=1), from an earlier call')
  })

  it('puts the original methods back when stopped', () => {
    const gl = fakeGL()
    startWebGLErrorChecks(gl)
    stopWebGLErrorChecks()
    expect(Object.hasOwn(gl, 'drawArraysInstanced')).toBe(false)
    expect(webGLErrorChecksOn()).toBe(false)
  })

  it('finds the context only on the WebGL backend', () => {
    const gl = fakeGL()
    const game = {
      renderer: {
        instance: {
          backend: { isWebGLBackend: true, gl },
        },
      },
    }
    vi.stubGlobal('Game', game)
    expect(rendererWebGLContext()).toBe(gl)
    game.renderer.instance.backend.isWebGLBackend = false
    expect(rendererWebGLContext()).toBeUndefined()
    vi.unstubAllGlobals()
  })
})
