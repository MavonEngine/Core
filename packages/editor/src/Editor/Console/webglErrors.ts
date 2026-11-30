import { addConsoleEntry } from './consoleCapture'

/**
 * The browser writes WebGL errors (`GL_INVALID_OPERATION: glDrawArraysInstanced: ...`) straight to DevTools, out of
 * reach of the page. The only way to see them from JavaScript is to ask `gl.getError()`, so this wraps the draw calls
 * and asks after each one. `getError()` waits for the GPU, which slows every frame down: off unless asked for.
 */

const DRAW_CALLS = [
  'drawArrays',
  'drawArraysInstanced',
  'drawElements',
  'drawElementsInstanced',
  'drawRangeElements',
] as const

type DrawCall = typeof DRAW_CALLS[number]

const PARAMS: Record<DrawCall, string[]> = {
  drawArrays: ['mode', 'first', 'count'],
  drawArraysInstanced: [
    'mode',
    'first',
    'count',
    'instanceCount',
  ],
  drawElements: ['mode', 'count', 'type', 'offset'],
  drawElementsInstanced: [
    'mode',
    'count',
    'type',
    'offset',
    'instanceCount',
  ],
  drawRangeElements: [
    'mode',
    'start',
    'end',
    'count',
    'type',
    'offset',
  ],
}

const ERRORS: Record<number, string> = {
  0x0500: 'INVALID_ENUM',
  0x0501: 'INVALID_VALUE',
  0x0502: 'INVALID_OPERATION',
  0x0505: 'OUT_OF_MEMORY',
  0x0506: 'INVALID_FRAMEBUFFER_OPERATION',
  0x9242: 'CONTEXT_LOST_WEBGL',
}

const MODES: Record<number, string> = {
  0: 'POINTS',
  1: 'LINES',
  2: 'LINE_LOOP',
  3: 'LINE_STRIP',
  4: 'TRIANGLES',
  5: 'TRIANGLE_STRIP',
  6: 'TRIANGLE_FAN',
}

const TYPES: Record<number, string> = {
  0x1401: 'UNSIGNED_BYTE',
  0x1403: 'UNSIGNED_SHORT',
  0x1405: 'UNSIGNED_INT',
}

let wrapped: WebGL2RenderingContext | undefined
const listeners = new Set<() => void>()

function describeCall(name: DrawCall, args: unknown[]) {
  const params = PARAMS[name].map((param, i) => {
    const value = args[i]
    const named = param === 'mode'
      ? MODES[value as number]
      : param === 'type'
        ? TYPES[value as number]
        : undefined
    return `${param}=${named ?? String(value)}`
  })
  return `${name}(${params.join(', ')})`
}

/** Every error the context has queued up, as names */
function drainErrors(gl: WebGL2RenderingContext): string[] {
  const errors: string[] = []
  // getError() hands back one error at a time, and the context can hold one per kind
  for (let i = 0; i < 8; i++) {
    const code = gl.getError()
    if (code === gl.NO_ERROR)
      break
    errors.push(ERRORS[code] ?? `0x${code.toString(16)}`)
  }
  return errors
}

/** The WebGL2 context three's renderer draws with, unless it runs on WebGPU */
export function rendererWebGLContext(): WebGL2RenderingContext | undefined {
  const backend = (window.Game?.renderer?.instance as { backend?: { isWebGLBackend?: boolean, gl?: WebGL2RenderingContext } } | undefined)?.backend
  return backend?.isWebGLBackend
    ? backend.gl ?? undefined
    : undefined
}

export function startWebGLErrorChecks(gl: WebGL2RenderingContext): void {
  if (wrapped === gl)
    return
  stopWebGLErrorChecks()
  wrapped = gl
  drainErrors(gl)

  for (const name of DRAW_CALLS) {
    const original = gl[name] as (...args: unknown[]) => void
    ;(gl as unknown as Record<string, unknown>)[name] = function (this: WebGL2RenderingContext, ...args: unknown[]) {
      // Left over from a call that isn't wrapped: a texture upload, a uniform, a buffer...
      for (const error of drainErrors(gl))
        addConsoleEntry('warn', [`WebGL: ${error}: before ${describeCall(name, args)}, from an earlier call`])
      original.apply(this, args)
      for (const error of drainErrors(gl))
        addConsoleEntry('warn', [`WebGL: ${error}: ${describeCall(name, args)}`])
    }
  }
  listeners.forEach(listener => listener())
}

export function stopWebGLErrorChecks(): void {
  if (!wrapped)
    return
  // The wrappers are own properties: removing them uncovers the prototype's methods again
  for (const name of DRAW_CALLS)
    delete (wrapped as unknown as Record<string, unknown>)[name]
  wrapped = undefined
  listeners.forEach(listener => listener())
}

export function webGLErrorChecksOn(): boolean {
  return wrapped !== undefined
}

export function subscribeWebGLErrorChecks(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
