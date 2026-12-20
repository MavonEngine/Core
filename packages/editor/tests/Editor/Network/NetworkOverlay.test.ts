// @vitest-environment jsdom

import type { ServerEntityView } from '@mavonengine/core/Networking/Client/NetworkManager'
import type { SyncSnapshot } from '@mavonengine/core/Networking/Debug/sync'
import type { BufferGeometry, Line, Mesh, MeshBasicMaterial } from 'three'
import Game from '@mavonengine/core/Game'
import { Scene, Vector3 } from 'three'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import NetworkOverlay, { ghostState } from '../../../src/Editor/Network/NetworkOverlay'
import SyncStore from '../../../src/Editor/Network/SyncStore'

/** A server that sends `snapshot` once, when watched */
function sends(snapshot: () => SyncSnapshot) {
  return vi.fn((update: (state: { sync?: SyncSnapshot }) => void) => {
    update({
      sync: snapshot(),
    })
    return () => {}
  })
}

// The real Game pulls in the renderer, which needs a canvas
vi.mock('@mavonengine/core/Game', () => ({
  default: {
    instance: vi.fn(),
  },
}))

const at = (x: number) => ({ x, y: 0, z: 0 })

function view(id: string, x: number, tick: number, receivedAt = performance.now()): ServerEntityView {
  return {
    id,
    type: 'rock',
    position: at(x),
    rotation: at(0),
    scale: { x: 1, y: 1, z: 1 },
    tick,
    receivedAt,
  }
}

function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  return {
    tick: 10,
    serverTime: 0,
    tickRate: 30,
    syncDistance: 50,
    players: [
      {
        id: 'p1',
        displayName: 'Ada',
        position: at(0),
        ack: 0,
        tracked: ['p1', 'rock'],
        lastState: null,
        account: null,
      },
      {
        id: 'p2',
        displayName: 'Bob',
        position: at(200),
        ack: 0,
        tracked: ['p2'],
        lastState: null,
        account: null,
      },
    ],
    editors: [],
    entities: [
      {
        id: 'rock',
        type: 'rock',
        position: at(1),
        rotation: at(0),
        scale: at(1),
        player: false,
        needsSync: false,
        trackedBy: 1,
        lastSentTick: 10,
      },
      {
        id: 'tree',
        type: 'tree',
        position: at(900),
        rotation: at(0),
        scale: at(1),
        player: false,
        needsSync: false,
        trackedBy: 0,
        lastSentTick: null,
      },
    ],
    ...overrides,
  }
}

describe('ghostState', () => {
  it('goes by what this client received when the server\'s sync is unknown', () => {
    expect(ghostState(view('rock', 0, 10), 10)).toBe('synced')
    expect(ghostState(view('rock', 0, 9), 10)).toBe('synced')
    expect(ghostState(view('rock', 0, 5), 10)).toBe('stale')
    expect(ghostState(view('rock', 0, 5), null)).toBe('synced')
  })

  it('marks entities no player is sent', () => {
    expect(ghostState(view('tree', 0, 10), 10, snapshot())).toBe('untracked')
    expect(ghostState(view('rock', 0, 10), 10, snapshot())).toBe('synced')
    // Without players nothing is tracked, which says nothing about the entity
    expect(ghostState(view('tree', 0, 10), 10, snapshot({ players: [] }))).toBe('synced')
  })

  it('goes by one player when viewing as it', () => {
    expect(ghostState(view('rock', 0, 10), 10, snapshot(), 'p1')).toBe('synced')
    expect(ghostState(view('rock', 0, 10), 10, snapshot(), 'p2')).toBe('untracked')
    expect(ghostState(view('p2', 0, 10), 10, snapshot(), 'p2')).toBe('synced')
    // A player that left: back to everyone's view
    expect(ghostState(view('rock', 0, 10), 10, snapshot(), 'gone')).toBe('synced')
  })
})

describe('networkOverlay', () => {
  let scene: Scene
  let serverView: { tick: number | null, entities: Map<string, ServerEntityView> }
  let entities: Map<string, { position: Vector3 }>
  let sync: SyncStore

  beforeEach(() => {
    localStorage.clear()
    scene = new Scene()
    serverView = {
      tick: 10,
      entities: new Map(),
    }
    entities = new Map()
    vi.mocked(Game.instance).mockReturnValue({
      scene,
      network: { serverView },
      world: {
        entities: { items: entities },
      },
    } as never)
    sync = new SyncStore(sends(snapshot))
  })

  it('stays out of the scene and asks nothing until something is switched on', () => {
    const source = sends(snapshot)
    const overlay = new NetworkOverlay(new SyncStore(source))
    overlay.update()

    expect(scene.children).toHaveLength(0)
    expect(source).not.toHaveBeenCalled()

    overlay.setOptions({ ghosts: true })
    expect(scene.children).toEqual([overlay.group])
    expect(overlay.group.userData.isEditorInternal).toBe(true)
    expect(source).toHaveBeenCalledTimes(1)

    overlay.setOptions({ ghosts: false })
    expect(scene.children).toHaveLength(0)
    overlay.dispose()
  })

  it('draws a ghost where the server said the entity is, with a line to where it is rendered', () => {
    const overlay = new NetworkOverlay(sync, { ghosts: true, rings: false, viewAs: null })
    serverView.entities.set('rock', view('rock', 4, 10))
    entities.set('rock', {
      position: new Vector3(4, 0, 0),
    })

    overlay.update()

    const ghost = overlay.group.getObjectByName('ServerGhost:rock')!
    expect(ghost.position.x).toBe(4)
    const line = overlay.group.children.find(child => child !== ghost)! as Line
    expect(line.visible).toBe(false)

    // The client renders it somewhere else than the server has it
    entities.get('rock')!.position.set(6, 0, 0)
    overlay.update()
    expect(line.visible).toBe(true)
    expect(Array.from(line.geometry.getAttribute('position').array)).toEqual([4, 0, 0, 6, 0, 0])

    // Nothing in the overlay can be picked in the viewport
    const hits: unknown[] = []
    ghost.raycast({} as never, hits as never)
    expect(hits).toEqual([])
    overlay.dispose()
  })

  it('colours ghosts by their sync state and removes ghosts of entities that are gone', async () => {
    const overlay = new NetworkOverlay(sync, { ghosts: true, rings: false, viewAs: null })
    serverView.entities.set('rock', view('rock', 1, 10))
    serverView.entities.set('tree', view('tree', 900, 10))
    entities.set('rock', {
      position: new Vector3(1, 0, 0),
    })
    entities.set('tree', {
      position: new Vector3(900, 0, 0),
    })

    overlay.update()
    const color = (id: string) => (overlay.group.getObjectByName(`ServerGhost:${id}`) as Mesh<BufferGeometry, MeshBasicMaterial>).material.color.getHex()
    expect(color('rock')).toBe(0x4EC9B0)
    expect(color('tree')).toBe(0x888888)

    overlay.setOptions({ viewAs: 'p2' })
    overlay.update()
    expect(color('rock')).toBe(0x888888)

    // Removed on the client and not heard of for a while
    entities.delete('tree')
    serverView.entities.set('tree', view('tree', 900, 3, performance.now() - 5000))
    overlay.update()
    expect(overlay.counts.ghosts).toBe(1)
    expect(overlay.group.getObjectByName('ServerGhost:tree')).toBeUndefined()
    overlay.dispose()
  })

  it('draws a ring of the sync distance around each player', async () => {
    const overlay = new NetworkOverlay(sync, { ghosts: false, rings: true, viewAs: 'p2' })

    overlay.update()

    expect(overlay.counts).toEqual({ ghosts: 0, rings: 2 })
    const ring = overlay.group.getObjectByName('SyncRing:p2') as Mesh<BufferGeometry, MeshBasicMaterial>
    expect(ring.position.x).toBe(200)
    expect(ring.scale.x).toBe(50)
    expect(ring.material.color.getHex()).toBe(0xFFFFFF)
    expect((overlay.group.getObjectByName('SyncRing:p1') as Mesh<BufferGeometry, MeshBasicMaterial>).material.color.getHex()).toBe(0x007ACC)

    overlay.setOptions({ rings: false, ghosts: true })
    overlay.update()
    expect(overlay.counts.rings).toBe(0)
    overlay.dispose()
  })

  it('remembers what was switched on, and tells listeners', () => {
    const overlay = new NetworkOverlay(sync)
    const changed = vi.fn()
    overlay.on('changed', changed)

    overlay.setOptions({ rings: true, viewAs: 'p1' })

    expect(changed).toHaveBeenCalledWith({ ghosts: false, rings: true, viewAs: 'p1' })
    overlay.dispose()

    // The viewed player is not remembered: it may be gone next time
    const next = new NetworkOverlay(sync)
    expect(next.options).toEqual({ ghosts: false, rings: true, viewAs: null })
    next.dispose()
  })
})

describe('syncStore', () => {
  it('watches while something listens and keeps the last state sent', () => {
    let update: (state: { sync?: SyncSnapshot, error?: string }) => void = () => {}
    const stop = vi.fn()
    const source = vi.fn((u: typeof update) => {
      update = u
      return stop
    })
    const store = new SyncStore(source)
    const listener = vi.fn()

    const unsubscribe = store.subscribe(listener)
    const second = store.subscribe(() => {})
    expect(source).toHaveBeenCalledTimes(1)

    update({
      sync: snapshot(),
    })
    expect(store.get().sync?.tick).toBe(10)
    expect(listener).toHaveBeenCalledTimes(1)

    unsubscribe()
    expect(stop).not.toHaveBeenCalled()
    second()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('reports why there is no state sync, once', () => {
    let update: (state: { error?: string }) => void = () => {}
    const store = new SyncStore((u) => {
      update = u
      return () => {}
    })
    const listener = vi.fn()
    store.subscribe(listener)

    update({ error: 'The game server is not connected' })
    update({ error: 'The game server is not connected' })

    expect(store.get()).toEqual({ error: 'The game server is not connected' })
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
