import { Object3D, Vector3 } from 'three'
import { PointsNodeMaterial } from 'three/webgpu'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Emitter from '../../src/Particles/System/Emitter'
import { skyState } from '../../src/Prefab/Sky/skyState'

const game = vi.hoisted(() => ({ scene: undefined as unknown as Object3D }))
vi.mock('../../src/Game', () => ({
  default: {
    instance: () => game,
  },
}))

class TestEmitter extends Emitter {}

function emitter() {
  game.scene = new Object3D()
  return new TestEmitter(new Vector3(), new PointsNodeMaterial(), 4, 1)
}

afterEach(() => {
  skyState.useWind(undefined)
})

describe('emitter wind', () => {
  it('has none without a Wind', () => {
    expect(emitter().windVelocity().toArray()).toEqual([0, 0, 0])
  })

  it('follows the Wind, scaled by its influence and turned into its own space', () => {
    skyState.useWind({
      speed: 4,
      from: 90,
      gustiness: 0,
      gustPeriod: 5,
      veer: 0,
    })
    skyState.advance(10)
    const e = emitter()
    const air = skyState.windAt(0, 0)
    expect(air.length()).toBeGreaterThan(0)
    expect(e.windVelocity().distanceTo(air)).toBeLessThan(1e-6)

    e.windInfluence = 0.5
    expect(e.windVelocity().distanceTo(air.clone().multiplyScalar(0.5))).toBeLessThan(1e-6)

    // Turned half way round, the air comes the other way in its own space
    e.windInfluence = 1
    e.mesh.rotation.y = Math.PI
    e.mesh.updateMatrixWorld()
    const local = e.windVelocity()
    expect(local.x).toBeCloseTo(-air.x)
    expect(local.z).toBeCloseTo(-air.z)

    e.windInfluence = 0
    expect(e.windVelocity().toArray()).toEqual([0, 0, 0])
  })
})

describe('turning the wind off', () => {
  it('leaves the emitter still in a Wind', () => {
    skyState.useWind({
      speed: 4,
      from: 90,
      gustiness: 0,
      gustPeriod: 5,
      veer: 0,
    })
    skyState.advance(10)
    const e = emitter()
    e.windEnabled = false
    expect(e.windVelocity().toArray()).toEqual([0, 0, 0])
  })
})
