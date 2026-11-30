/*
 * Messages from plugins' dev entries to their client entries in the open game pages, dev only: a dev entry calls
 * `ctx.notify(event, data)`, the dev server sends it over Vite's socket, and the dev bridge in each page hands it to the
 * handlers the plugin's client entry gave `ctx.onDevMessage(event, handler)`.
 */

/** The Vite custom event the messages travel as */
export const PLUGIN_MESSAGE = 'mavonengine:plugin:message'

export interface PluginMessage {
  package: string
  event: string
  data?: unknown
}

type Handler = (data: any) => void

const handlers = new Map<string, Set<Handler>>()

const key = (pkg: string, event: string) => `${pkg}\0${event}`

/** Call `handler` with the data of every `event` the dev entry of `pkg` sends. Returns its removal */
export function onPluginMessage(pkg: string, event: string, handler: Handler): () => void {
  const k = key(pkg, event)
  if (!handlers.has(k))
    handlers.set(k, new Set())
  handlers.get(k)!.add(handler)
  return () => {
    handlers.get(k)?.delete(handler)
  }
}

/** Hand a message from the dev server to its handlers. Anything that isn't a message is ignored, a throwing handler logged */
export function deliverPluginMessage(message: unknown) {
  const { package: pkg, event, data } = (message ?? {}) as Partial<PluginMessage>
  if (typeof pkg !== 'string' || typeof event !== 'string')
    return
  for (const handler of handlers.get(key(pkg, event)) ?? []) {
    try {
      handler(data)
    }
    catch (err) {
      console.error(`${pkg}: handling ${event} failed`, err)
    }
  }
}
