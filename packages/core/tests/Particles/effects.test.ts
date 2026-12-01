import type { PooledParticle } from '../../src/Particles/System/PooledEmitter'
import { Object3D, Vector3 } from 'three'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createParticleEffect, getParticleNames } from '../../src/Particles/System/ParticlePreviewRegistry'
import PooledEmitter from '../../src/Particles/System/PooledEmitter'
import '../../src/Particles/Effects/Debris'
import '../../src/Particles/Effects/DustPuff'
import '../../src/Particles/Effects/Explosion'
import '../../src/Particles/Effects/Fire'
import '../../src/Particles/Effects/Rain'
import '../../src/Particles/Effects/Smoke'
import '../../src/Particles/Effects/Snow'
import '../../src/Particles/Effects/Sparks'

const game = vi.hoisted(() => ({
  scene: undefined as unknown as Object3D,
  camera: { worldPosition: undefined as unknown },
  resources: {
    items: {},
    loaded: 0,
    toLoad: 0,
    on: () => {},
    off: () => {},
  },
}))
vi.mock('../../src/Game', () => ({
  default: {
    instance: () => game,
  },
}))

/** Lets particles out straight up at 1 m/s from the origin */
class TestEmitter extends PooledEmitter {
  protected spawn(particle: PooledParticle): void {
    particle.velocity.set(0, 1, 0)
  }
}

function out(emitter: PooledEmitter) {
  return emitter.particles.filter(particle => particle.age < particle.decay).length
}

beforeEach(() => {
  game.scene = new Object3D()
  game.camera.worldPosition = new Vector3()
})

describe('pooledEmitter', () => {
  it('lets particles out at its rate, never more than its pool', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 5,
      rate: 10,
      lifetime: [10, 10],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    expect(emitter.alive).toBe(false)
    emitter.update(0.25)
    expect(out(emitter)).toBe(2)
    emitter.update(1)
    expect(out(emitter)).toBe(5)
  })

  it('stops letting them out, and they die off', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 10,
      rate: 10,
      lifetime: [0.5, 0.5],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    emitter.update(0.3)
    emitter.emitting = false
    emitter.update(0.6)
    expect(emitter.alive).toBe(false)
    expect([...emitter.alphas].every(alpha => alpha === 0)).toBe(true)
  })

  it('bursts by its burst scale, at least one', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 50,
      burstScale: 0.1,
      lifetime: [1, 1],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    emitter.burst(30)
    expect(out(emitter)).toBe(3)
    emitter.burst(1)
    expect(out(emitter)).toBe(4)
    emitter.burst(0)
    expect(out(emitter)).toBe(4)
  })

  it('repeats its burst while emitting, at once and then every so often', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 50,
      repeat: { every: 1, count: 5 },
      lifetime: [10, 10],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    emitter.update(0.1)
    expect(out(emitter)).toBe(5)
    emitter.update(0.5)
    expect(out(emitter)).toBe(5)
    emitter.update(0.5)
    expect(out(emitter)).toBe(10)
  })

  it('moves them, grows them over their life, and bounces them off the ground', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 1,
      lifetime: [2, 2],
      size: [1, 3],
      color: [0xFFFFFF, 0xFFFFFF],
      gravity: 5,
      bounce: 0.5,
      fadeIn: 0,
    })
    emitter.burst(1)
    emitter.update(0.1)
    expect(emitter.positions[1]).toBeGreaterThan(0)
    expect(emitter.scales[0]).toBeCloseTo(1.1)
    for (let i = 0; i < 5; i++)
      emitter.update(0.1)
    const particle = emitter.particles[0]
    expect(particle.position.y).toBeGreaterThanOrEqual(0)
    expect(emitter.lives[0]).toBeCloseTo(0.3)
  })
})

describe('around the camera', () => {
  it('starts new particles around the camera sideways, and leaves those out where they are', () => {
    const emitter = new TestEmitter(new Vector3(2, 0, 0), {
      maxParticles: 2,
      lifetime: [10, 10],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    game.scene.add(emitter.mesh)
    emitter.aroundCamera = true
    ;(game.camera.worldPosition as Vector3).set(10, 5, -4)
    emitter.burst(1)
    // From the emitter at x = 2 to the camera, at the emitter's height
    expect(emitter.particles[0].position.toArray()).toEqual([8, 0, -4])

    ;(game.camera.worldPosition as Vector3).set(-20, 5, 0)
    emitter.burst(1)
    expect(emitter.particles[0].position.toArray()).toEqual([8, 0, -4])
    expect(emitter.particles[1].position.toArray()).toEqual([-22, 0, 0])
  })

  it('is off unless asked for', () => {
    const emitter = new TestEmitter(new Vector3(), {
      maxParticles: 1,
      lifetime: [10, 10],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
    })
    ;(game.camera.worldPosition as Vector3).set(10, 5, -4)
    emitter.burst(1)
    expect(emitter.particles[0].position.toArray()).toEqual([0, 0, 0])
  })

  it('centres the rain on the camera', () => {
    const effect = createParticleEffect('Rain', new Vector3())!
    effect.aroundCamera = true
    ;(game.camera.worldPosition as Vector3).set(30, 2, 7)
    effect.update(0.1)
    const rain = effect.emitters[0] as unknown as { uniforms: { uCenter: { value: Vector3 } } }
    expect(rain.uniforms.uCenter.value.toArray()).toEqual([30, 0, 7])
    effect.destroy()
  })
})

describe('the built-in effects', () => {
  it('are all registered', () => {
    expect(getParticleNames()).toEqual(expect.arrayContaining([
      'Debris',
      'Dust Puff',
      'Explosion',
      'Fire',
      'Rain',
      'Smoke',
      'Snow',
      'Sparks',
    ]))
  })

  it.each([
    'Debris',
    'Dust Puff',
    'Explosion',
    'Fire',
    'Rain',
    'Smoke',
    'Snow',
    'Sparks',
  ])('%s plays, stops and finishes', (name) => {
    const effect = createParticleEffect(name, new Vector3(1, 0, 2))!
    expect(effect.emitters.length).toBeGreaterThan(0)
    for (let i = 0; i < 30; i++)
      effect.update(0.1)
    expect(effect.alive).toBe(true)

    effect.burst(5)
    effect.stop()
    for (let i = 0; i < 400; i++)
      effect.update(0.1)
    expect(effect.alive).toBe(false)
    effect.destroy()
    expect(game.scene.children).toHaveLength(0)
  })
})
