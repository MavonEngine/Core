import type NetworkManager from '@mavonengine/core/Networking/Client/NetworkManager'
import type { SyncSnapshot } from '@mavonengine/core/Networking/Debug/sync'

export interface SyncState {
  /** The server's state sync, undefined until the first one or while there's no connection */
  sync?: SyncSnapshot
  error?: string
}

/** Starts sending `update` the state sync as it changes, returns a function that stops it */
export type SyncSource = (update: (state: SyncState) => void) => () => void

/** Seconds between looks for this tab's connection while it has none: a local check, no request */
const CONNECTION_CHECK_MS = 1000

/**
 * The state sync over this tab's game connection: the server sends it when it changes (see
 * `NetworkManager.watchSync()`), nothing is asked for over HTTP
 */
export const socketSyncSource: SyncSource = (update) => {
  let network: NetworkManager | undefined
  let detach = () => {}

  const attach = () => {
    const current = (window.Game as { network?: NetworkManager } | undefined)?.network
    if (current === network)
      return
    detach()
    network = current
    if (!current) {
      update({ error: 'This tab is not connected to a game server' })
      return
    }
    const onSync = (sync: SyncSnapshot) => update({ sync })
    const onDisconnect = () => update({ error: 'The game server is not connected' })
    current.on('sync', onSync)
    current.on('disconnect', onDisconnect)
    current.watchSync(true)
    detach = () => {
      current.off('sync', onSync)
      current.off('disconnect', onDisconnect)
      current.watchSync(false)
    }
  }

  attach()
  // The editor's connection may come later, or be made anew
  const timer = setInterval(attach, CONNECTION_CHECK_MS)
  return () => {
    clearInterval(timer)
    detach()
  }
}

/**
 * The server's state sync while something listens: the sync overlay or the Network panel. Sent by the server when it
 * changes.
 */
export default class SyncStore {
  private state: SyncState = {}
  private listeners = new Set<() => void>()
  private stop?: () => void

  constructor(private source: SyncSource = socketSyncSource) { }

  /** Stable until the next change, for `useSyncExternalStore` */
  get = (): SyncState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.stop ??= this.source(state => this.set(state))

    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size && this.stop) {
        this.stop()
        this.stop = undefined
      }
    }
  }

  private set(state: SyncState) {
    // The same error again: listeners don't re-render
    if (state.error && state.error === this.state.error && !this.state.sync)
      return
    this.state = state
    this.listeners.forEach(listener => listener())
  }
}
