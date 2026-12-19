import type Server from '../../src/Networking/Server/Server'
import type { SkySnapshot } from '../../src/Prefab/Sky/skyState'
import type GameObject from '../../src/World/GameObject'
import { afterEach, describe, expect, it } from 'vitest'
import { SKY_STATE_REQUEST } from '../../src/Prefab/Sky/skyProtocol'
import { registerSkyServer } from '../../src/Prefab/Sky/skyServer'
import { CLOCK_DEFAULTS, SKY_STATE_EVENT, SkyState, skyState } from '../../src/Prefab/Sky/skyState'
import { getSceneObject } from '../../src/Scene/SceneObjectRegistry'
import EventEmitter from '../../src/Utils/EventEmitter'

/** A server's game loop and its connections, recording what it sends */
function fakeServer() {
  const game = new EventEmitter() as EventEmitter & { onUpdate(cb: (delta: number) => void): void, tick(delta: number): void }
  const updates: ((delta: number) => void)[] = []
  game.onUpdate = cb => updates.push(cb)
  game.tick = delta => updates.forEach(cb => cb(delta))
  const broadcasts: unknown[] = []
  const server = {
    game,
    broadcast: (event: string, data: unknown) => broadcasts.push({
      event,
      data: JSON.parse(JSON.stringify(data)),
    }),
  }
  return { server: server as unknown as Server<GameObject>, game, broadcasts }
}

function fakeChannel() {
  const handlers = new Map<string, () => void>()
  const sent: { event: string, data: unknown }[] = []
  return {
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    emit: (event: string, data: unknown) => sent.push({
      event,
      data: JSON.parse(JSON.stringify(data)),
    }),
    ask: (event: string) => handlers.get(event)?.(),
    sent,
  }
}

afterEach(() => skyState.reset())

describe('the sky on the server', () => {
  const { server, game, broadcasts } = fakeServer()
  registerSkyServer(server)

  it('builds the Sun, the Wind and the Clouds from the scene, and nothing for what only draws', () => {
    const sun = getSceneObject('prefab:Sun')!.server!({
      id: 's',
      type: 'prefab:Sun',
      transform: {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      props: { time: 7, dayLength: 1 },
    }, {} as never)
    expect(sun).toBeTruthy()
    expect(skyState.clock?.dayLength).toBe(1)
    expect(skyState.time).toBe(7)
    // One of each
    expect(getSceneObject('prefab:Sun')!.server!({
      id: 's2',
      type: 'prefab:Sun',
      transform: {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
    }, {} as never)).toBeNull()
    expect(getSceneObject('prefab:Sky')?.server).toBeUndefined()
    ;(sun as GameObject).destroy()
    expect(skyState.clock).toBeUndefined()
  })

  it('runs the clock every tick and sends it on changes and every few seconds', () => {
    skyState.useClock({ ...CLOCK_DEFAULTS, time: 6, dayLength: 1 })
    broadcasts.length = 0
    game.tick(0.1)
    expect(broadcasts).toHaveLength(1)
    game.tick(0.1)
    expect(broadcasts).toHaveLength(1)
    for (let i = 0; i < 100; i++)
      game.tick(0.1)
    expect(broadcasts).toHaveLength(2)
    skyState.setTime(20)
    game.tick(0.1)
    expect(broadcasts).toHaveLength(3)
    expect(broadcasts.at(-1)).toMatchObject({ event: SKY_STATE_EVENT })
    expect(skyState.time).toBeCloseTo(20 + 0.1 * 24 / 60, 5)
  })

  it('sends a newcomer the state, and again when it asks; a client following it agrees', () => {
    skyState.useClock({ ...CLOCK_DEFAULTS, time: 9, dayLength: 2 })
    game.tick(30)
    const channel = fakeChannel()
    game.trigger('peerConnected', channel)
    channel.ask(SKY_STATE_REQUEST)
    expect(channel.sent.map(s => s.event)).toEqual([SKY_STATE_EVENT, SKY_STATE_EVENT])

    const client = new SkyState()
    client.useClock({ ...CLOCK_DEFAULTS, time: 9, dayLength: 2 })
    client.applySnapshot(channel.sent[0]!.data as SkySnapshot)
    expect(client.time).toBeCloseTo(skyState.time, 8)
    game.tick(1)
    client.advance(1)
    expect(client.time).toBeCloseTo(skyState.time, 8)
  })
})
