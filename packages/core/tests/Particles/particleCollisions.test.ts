import type { World } from '@dimforge/rapier3d-compat'
import type { PooledEmitterOptions, PooledParticle } from '../../src/Particles/System/PooledEmitter'
import RAPIER from '@dimforge/rapier3d-compat'
import { Object3D, Vector3 } from 'three'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { _clearParticleContacts, particleContactLines } from '../../src/Particles/System/particleContacts'
import PooledEmitter, { bounceOff } from '../../src/Particles/System/PooledEmitter'

const game = vi.hoisted(() => ({
  scene: undefined as unknown as Object3D,
  physicsWorld: undefined as World | undefined,
  physicsDebugRender: undefined as { enabled: boolean } | undefined,
}))
vi.mock('../../src/Game', () => ({
  default: {
    instance: () => game,
  },
}))

/** Drops its particles from `from`, still */
class DropEmitter extends PooledEmitter {
  constructor(position: Vector3, private readonly from: Vector3, options: Partial<PooledEmitterOptions> = {}) {
    super(position, {
      maxParticles: 1,
      lifetime: [100, 100],
      size: [1, 1],
      color: [0xFFFFFF, 0xFFFFFF],
      gravity: 9.8,
      bounce: 0.5,
      friction: 0,
      ...options,
    })
    this.collideWithScene = true
  }

  protected spawn(particle: PooledParticle): void {
    particle.position.copy(this.from)
  }
}

/** Run `seconds` of it in small steps, the lowest height the particle went to and whether it ever went up */
function run(emitter: PooledEmitter, seconds: number) {
  let lowest = Infinity
  let rose = false
  for (let t = 0; t < seconds; t += 1 / 60) {
    emitter.update(1 / 60)
    const particle = emitter.particles[0]
    lowest = Math.min(lowest, particle.position.y)
    rose ||= particle.velocity.y > 0
  }
  return { lowest, rose }
}

beforeAll(async () => {
  await RAPIER.init()
})

beforeEach(() => {
  game.scene = new Object3D()
  const world = new RAPIER.World({ x: 0, y: 0, z: 0 })
  // A table: its top at y = 1, from x = -2 to 2
  world.createCollider(RAPIER.ColliderDesc.cuboid(2, 0.5, 2).setTranslation(0, 0.5, 0))
  world.step()
  game.physicsWorld = world
})

describe('bounceOff', () => {
  it('sends back what goes into the surface, less its bounce, and keeps what goes along it, less friction', () => {
    const velocity = new Vector3(2, -4, 0)
    bounceOff(velocity, new Vector3(0, 1, 0), 0.5, 0.25)
    expect(velocity.x).toBeCloseTo(1.5)
    expect(velocity.y).toBeCloseTo(2)
  })

  it('lets a slow one lie on the surface', () => {
    const velocity = new Vector3(0, -0.5, 0)
    bounceOff(velocity, new Vector3(0, 1, 0), 0.5, 0)
    expect(velocity.y).toBe(0)
  })

  it('leaves one moving away from the surface', () => {
    const velocity = new Vector3(0, 3, 0)
    bounceOff(velocity, new Vector3(0, 1, 0), 0.5, 0)
    expect(velocity.y).toBe(3)
  })
})

describe('colliding particles', () => {
  it('bounce off a collider of the physics world, and come to rest on it', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0))
    emitter.burst(1)
    const { lowest, rose } = run(emitter, 4)
    expect(rose).toBe(true)
    expect(lowest).toBeGreaterThan(0.99)
    expect(emitter.particles[0].position.y).toBeCloseTo(1, 1)
    expect(Math.abs(emitter.particles[0].velocity.y)).toBeLessThan(0.5)
  })

  it('hit it in the world, wherever the emitter is', () => {
    // The emitter 5 m up: its particle starts 2 m above the table
    const emitter = new DropEmitter(new Vector3(0, 5, 0), new Vector3(0, -2, 0))
    game.scene.add(emitter.mesh)
    emitter.burst(1)
    run(emitter, 4)
    // In the emitter's space, the table's top is 4 m down
    expect(emitter.particles[0].position.y).toBeCloseTo(-4, 1)
  })

  it('fall off its edge onto nothing', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(3, 3, 0))
    emitter.burst(1)
    expect(run(emitter, 2).lowest).toBeLessThan(-5)
  })

  it('record where they hit for the physics debug view, only while it shows', () => {
    _clearParticleContacts()
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0))
    emitter.burst(1)
    run(emitter, 1)
    expect(particleContactLines().vertices).toHaveLength(0)

    game.physicsDebugRender = { enabled: true }
    emitter.burst(1)
    emitter.particles[0].position.set(0, 3, 0)
    emitter.particles[0].velocity.set(0, 0, 0)
    run(emitter, 1)
    game.physicsDebugRender = undefined
    const { vertices } = particleContactLines()
    expect(vertices.length).toBeGreaterThanOrEqual(6)
    // On the table's top, pointing up
    expect(vertices[1]).toBeCloseTo(1, 2)
    expect(vertices[4]).toBeGreaterThan(vertices[1])
  })

  it('use the emitter\'s own ground when not colliding with the scene', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0))
    emitter.collideWithScene = false
    emitter.burst(1)
    const { lowest, rose } = run(emitter, 2)
    expect(rose).toBe(true)
    expect(lowest).toBeCloseTo(0, 5)
  })

  it('use the emitter\'s own ground without a physics world', () => {
    game.physicsWorld = undefined
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0))
    emitter.burst(1)
    expect(run(emitter, 2).lowest).toBeCloseTo(0, 5)
  })

  it('pass through when they start inside a collider, rather than stick', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 0.5, 0))
    emitter.burst(1)
    expect(run(emitter, 1).lowest).toBeLessThan(-1)
  })

  it('stick where they land and stay there for their rest, wind or not', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0), {
      bounce: undefined,
      stick: true,
      restFor: [5, 5],
    })
    emitter.burst(1)
    run(emitter, 2)
    const particle = emitter.particles[0]
    expect(particle.landed).toBe(true)
    expect(particle.position.y).toBeCloseTo(1, 1)
    const landedAt = particle.position.clone()
    // Lying there it doesn't move, nor cast rays
    const cast = vi.spyOn(game.physicsWorld!, 'castRayAndGetNormal')
    run(emitter, 2)
    expect(particle.position.equals(landedAt)).toBe(true)
    expect(cast).not.toHaveBeenCalled()
    // It decays its rest after it landed, not at its 100 s lifetime
    expect(particle.decay).toBeLessThan(10)
    run(emitter, 4)
    expect(emitter.alive).toBe(false)
  })

  it('stick to the emitter\'s own ground without the collider', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0), { bounce: undefined, stick: true })
    emitter.collideWithScene = false
    emitter.burst(1)
    run(emitter, 2)
    expect(emitter.particles[0].landed).toBe(true)
    expect(emitter.particles[0].position.y).toBe(0)
  })

  it('pass through everything without a bounce', () => {
    const emitter = new DropEmitter(new Vector3(), new Vector3(0, 3, 0), { bounce: undefined })
    emitter.burst(1)
    expect(run(emitter, 2).lowest).toBeLessThan(-5)
  })
})
