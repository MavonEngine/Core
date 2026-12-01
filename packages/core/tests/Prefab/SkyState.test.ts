import type { NodeRunContext } from '../../src/Graph/NodeRegistry'
import { Vector3 } from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudDensityAt } from '../../src/Prefab/Sky/cloudNoise'
import { SKY_NODES } from '../../src/Prefab/Sky/skyNodes'
import { CLOCK_DEFAULTS, CLOUD_LAYER_DEFAULTS, SkyState, skyState, WIND_DEFAULTS } from '../../src/Prefab/Sky/skyState'

const node = (type: string) => SKY_NODES.find(n => n.type === type)!

function runContext(): NodeRunContext & { logged: string[] } {
  const logged: string[] = []
  return {
    parameters: {},
    values: {},
    time: 0,
    event: {},
    state: {},
    after: () => {},
    emit: () => {},
    log: message => logged.push(message),
    logged,
  }
}

afterEach(() => skyState.reset())

describe('skyState', () => {
  it('runs the clock at the day length', () => {
    const sky = new SkyState()
    sky.useClock({ ...CLOCK_DEFAULTS, time: 6, dayLength: 24 })
    // 24 real minutes a day: an hour a minute
    sky.advance(60)
    expect(sky.time).toBeCloseTo(7, 5)
    sky.setClock({ dayLength: 0 })
    sky.advance(600)
    expect(sky.time).toBeCloseTo(7, 5)
  })

  it('fires sunrise, sunset and the hours as the clock passes them', () => {
    const sky = new SkyState()
    sky.useClock({ ...CLOCK_DEFAULTS, time: 3, dayLength: 24 })
    const events: string[] = []
    sky.on('sunrise', () => events.push('sunrise'))
    sky.on('sunset', () => events.push('sunset'))
    sky.on('hour', (hour: number) => events.push(`hour ${hour}`))
    for (let i = 0; i < 24 * 60 + 5; i++)
      sky.advance(1)
    expect(events.filter(e => e === 'sunrise')).toHaveLength(1)
    expect(events.filter(e => e === 'sunset')).toHaveLength(1)
    expect(events.filter(e => e.startsWith('hour'))).toHaveLength(24)
    expect(events.indexOf('sunrise')).toBeLessThan(events.indexOf('sunset'))
  })

  it('doesn\'t fire for a time that was set', () => {
    const sky = new SkyState()
    sky.useClock({ ...CLOCK_DEFAULTS, time: 3 })
    const fired = vi.fn()
    sky.on('sunrise', fired)
    sky.on('hour', fired)
    sky.advance(1)
    sky.setTime(12)
    sky.advance(1)
    expect(fired).not.toHaveBeenCalled()
  })

  it('blows the way the wind comes from, and moves the clouds with it', () => {
    const sky = new SkyState()
    sky.useWind({
      ...WIND_DEFAULTS,
      speed: 10,
      from: 90,
      gustiness: 0,
      veer: 0,
    })
    sky.advance(2)
    // From +x: towards -x
    expect(sky.windVelocity.x).toBeCloseTo(-10, 5)
    expect(sky.windVelocity.z).toBeCloseTo(0, 5)
    // The noise moves against it, so the clouds move with it
    expect(sky.windOffset.x).toBeCloseTo(20, 5)
  })

  it('carries on as the server has it, from a snapshot', () => {
    const server = new SkyState()
    server.useClock({ ...CLOCK_DEFAULTS, time: 8, dayLength: 10 })
    server.useWind({ ...WIND_DEFAULTS })
    server.advance(37)

    const client = new SkyState()
    client.useClock({ ...CLOCK_DEFAULTS })
    client.useWind({ ...WIND_DEFAULTS, speed: 1 })
    client.applySnapshot(server.snapshot())
    expect(client.authority).toBe('remote')
    expect(client.wind!.speed).toBe(WIND_DEFAULTS.speed)

    server.advance(5)
    client.advance(5)
    expect(client.time).toBeCloseTo(server.time, 8)
    expect(client.windVelocity.distanceTo(server.windVelocity)).toBeLessThan(1e-9)
    expect(client.windOffset.distanceTo(server.windOffset)).toBeLessThan(1e-9)
  })

  it('gives a part the scene builds after a snapshot the server\'s settings, not the scene\'s', () => {
    const server = new SkyState()
    server.useClock({ ...CLOCK_DEFAULTS, time: 20 })
    const client = new SkyState()
    client.applySnapshot(server.snapshot())
    client.useClock({ ...CLOCK_DEFAULTS, time: 9 })
    expect(client.time).toBe(20)
    expect(client.sunDirection.y).toBeLessThan(0.2)
  })
})

describe('sky nodes', () => {
  it('read the state', () => {
    skyState.useClock({ ...CLOCK_DEFAULTS, time: 22.5 })
    skyState.useWind({
      ...WIND_DEFAULTS,
      speed: 3,
      gustiness: 0,
      veer: 0,
    })
    skyState.advance(0)
    expect(node('sky.timeOfDay').eval!({}, runContext())).toEqual({ time: 22.5, hour: 22 })
    expect(node('sky.sun').eval!({}, runContext()).night).toBe(true)
    expect(node('sky.wind').eval!({}, runContext()).speed).toBeCloseTo(3, 5)
  })

  it('set it on the side that decides', () => {
    skyState.useClock({ ...CLOCK_DEFAULTS })
    const context = runContext()
    node('sky.setTimeOfDay').run!({ time: 18 }, context)
    expect(skyState.time).toBe(18)
    expect(context.logged).toEqual([])
  })

  it('leave it to the server when following one, and say so', () => {
    skyState.useClock({ ...CLOCK_DEFAULTS, time: 10 })
    skyState.applySnapshot(skyState.snapshot())
    const context = runContext()
    node('sky.setTimeOfDay').run!({ time: 18 }, context)
    expect(skyState.time).toBe(10)
    expect(context.logged[0]).toMatch(/server/)
  })

  it('say when there\'s nothing to set', () => {
    const context = runContext()
    node('sky.setWind').run!({ speed: 4 }, context)
    expect(context.logged[0]).toMatch(/no Wind/)
  })
})

describe('cloudDensityAt', () => {
  it('finds clouds in the layer and none above or below it', () => {
    const layer = { ...CLOUD_LAYER_DEFAULTS, coverage: 1 }
    const offset = new Vector3()
    let inside = 0
    const p = new Vector3()
    for (let x = 0; x < 20000; x += 250) {
      expect(cloudDensityAt(p.set(x, 100, 0), layer, offset, 0)).toBe(0)
      expect(cloudDensityAt(p.set(x, 3000, 0), layer, offset, 0)).toBe(0)
      inside += cloudDensityAt(p.set(x, 750, 0), layer, offset, 0) > 0
        ? 1
        : 0
    }
    expect(inside).toBeGreaterThan(0)
    expect(cloudDensityAt(p.set(0, 750, 0), { ...layer, mode: 'off' }, offset, 0)).toBe(0)
  })
})
