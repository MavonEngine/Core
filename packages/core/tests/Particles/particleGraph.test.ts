import type Emitter from '../../src/Particles/System/Emitter'
import { Object3D, Vector3 } from 'three'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphPreview, PREVIEW_SELF } from '../../src/Graph/Logic/GraphPreview'
import { parseGraphData } from '../../src/Graph/types'
import { ParticleEffectObject, sceneParticles } from '../../src/Particles/ParticleEffectObject'
import { registerParticleNodes, usesParticleNodes } from '../../src/Particles/particleNodes'
import ParticleEffect from '../../src/Particles/System/ParticleEffect'
import { registerParticle } from '../../src/Particles/System/ParticlePreviewRegistry'

const game = vi.hoisted(() => ({
  scene: undefined as unknown as Object3D,
  world: {
    entities: {
      items: new Map<string, unknown>(),
    },
    add(objects: Record<string, unknown>) {
      for (const [id, object] of Object.entries(objects))
        game.world.entities.items.set(id, object)
    },
  },
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}))
vi.mock('../../src/Game', () => ({
  default: {
    instance: () => game,
  },
}))
vi.mock('../../src/BaseGame', () => ({
  default: {
    instance: () => game,
  },
}))

/** Keeps 3 particles out while emitting, and loses one a tick once stopped */
class FakeEmitter {
  mesh = new Object3D()
  emitting = true
  garbageCollect = false
  out = 0
  get alive() {
    return this.out > 0
  }

  burst(count: number) {
    this.out += count
  }

  clear() {
    this.out = 0
  }

  update() {
    this.out = this.emitting
      ? Math.max(this.out, 3)
      : Math.max(0, this.out - 1)
  }

  destroy() {
    this.garbageCollect = true
    this.mesh.removeFromParent()
  }
}

class FakeEffect extends ParticleEffect {
  constructor() {
    super()
    this.emitters.push(new FakeEmitter() as unknown as Emitter)
  }
}

function emitterOf(object: ParticleEffectObject) {
  return object.effect!.emitters[0] as unknown as FakeEmitter
}

/** A graph from nodes and `from.port -> to.port` edges */
function graph(nodes: { id: string, type: string, values?: Record<string, unknown> }[], edges: string[]) {
  return parseGraphData({
    kind: 'logic',
    name: 'test',
    nodes,
    edges: edges.map((edge) => {
      const [from, to] = edge.split(' -> ').map(end => end.split('.'))
      return {
        from: { node: from[0], port: from[1] },
        to: { node: to[0], port: to[1] },
      }
    }),
  })
}

beforeAll(() => {
  registerParticleNodes()
  registerParticle('Fake', {
    preview: {
      cameraPosition: [0, 0, 1],
      cameraTarget: [0, 0, 0],
      create: () => null,
    },
    spawn: () => new FakeEffect(),
  })
})

beforeEach(() => {
  game.scene = new Object3D()
  game.world.entities.items.clear()
})

describe('particleEffect', () => {
  it('stops, finishes once its particles are gone, and plays again', () => {
    const finished = vi.fn()
    const object = new ParticleEffectObject('fx', { effect: 'Fake' }, new Vector3(1, 2, 3), { onFinished: finished })
    expect(object.instance.parent).toBe(game.scene)
    expect(object.instance.position.toArray()).toEqual([1, 2, 3])
    expect(emitterOf(object).mesh.parent).toBe(object.instance)

    object.update(0.1)
    expect(object.alive).toBe(true)
    object.stop()
    for (let i = 0; i < 5; i++)
      object.update(0.1)
    expect(object.alive).toBe(false)
    expect(finished).toHaveBeenCalledTimes(1)

    object.play()
    object.update(0.1)
    expect(object.alive).toBe(true)
  })

  it('starts stopped with playing false, and hands that to emitters added later', () => {
    const object = new ParticleEffectObject('fx', { effect: 'Fake', playing: false }, new Vector3())
    object.update(0.1)
    expect(object.alive).toBe(false)

    const late = new FakeEmitter()
    late.out = 3
    object.effect!.emitters.push(late as unknown as Emitter)
    object.update(0.1)
    expect(late.emitting).toBe(false)
    expect(late.out).toBe(0)
    expect(late.mesh.parent).toBe(object.instance)
  })

  it('hands its wind switch to its emitters, also when changed later', () => {
    const object = new ParticleEffectObject('fx', { effect: 'Fake', wind: false }, new Vector3())
    const emitter = emitterOf(object) as unknown as { windEnabled?: boolean }
    object.update(0.1)
    expect(object.wind).toBe(false)
    expect(emitter.windEnabled).toBe(false)

    object.wind = true
    object.update(0.1)
    expect(emitter.windEnabled).toBe(true)
    expect(object.props.wind).toBeUndefined()
  })

  it('checks the scene\'s colliders only with its collider on', () => {
    const off = new ParticleEffectObject('a', { effect: 'Fake' }, new Vector3())
    expect(off.collider).toBe(false)
    expect(off.effect!.collideWithScene).toBe(false)

    const on = new ParticleEffectObject('b', { effect: 'Fake', collider: true }, new Vector3())
    expect(on.effect!.collideWithScene).toBe(true)
    on.collider = false
    expect(on.effect!.collideWithScene).toBe(false)
    expect(on.props.collider).toBeUndefined()
  })

  it('hands its around camera switch to its effect', () => {
    const object = new ParticleEffectObject('fx', { effect: 'Fake' }, new Vector3())
    expect(object.effect!.aroundCamera).toBe(false)
    object.aroundCamera = true
    expect(object.effect!.aroundCamera).toBe(true)
    expect(object.props.aroundCamera).toBe(true)
    expect(new ParticleEffectObject('fx2', { effect: 'Fake', aroundCamera: true }, new Vector3()).effect!.aroundCamera).toBe(true)
  })

  it('plays no effect for a name that is not registered', () => {
    const object = new ParticleEffectObject('fx', { effect: 'Nope' }, new Vector3())
    expect(object.effect).toBeNull()
    object.update(0.1)
  })
})

describe('particle nodes in the scene', () => {
  it('spawns with the collider when asked', () => {
    expect(sceneParticles.spawn('Fake', [0, 0, 0], 0)!.collider).toBe(false)
    expect(sceneParticles.spawn('Fake', [0, 0, 0], 0, { collider: true })!.effect!.collideWithScene).toBe(true)
  })

  it('spawns a burst into the world, which removes itself when done', () => {
    const object = sceneParticles.spawn('Fake', [0, 1, 0], 2)!
    expect(game.world.entities.items.get(object.id)).toBe(object)
    expect(sceneParticles.find(object.id)).toBe(object)
    expect(object.playing).toBe(false)
    for (let i = 0; i < 4; i++)
      object.update(0.1)
    expect(object.garbageCollect).toBe(true)
    expect(sceneParticles.find(object.id)).toBeUndefined()
  })
})

describe('usesParticleNodes', () => {
  it('finds a node of the Particles category', () => {
    expect(usesParticleNodes(graph([
      { id: 'start', type: 'event.start' },
    ], []))).toBe(false)
    expect(usesParticleNodes(graph([
      { id: 'burst', type: 'particles.burst' },
    ], []))).toBe(true)
  })
})

describe('graphPreview', () => {
  it('spawns into its own world and hears when a burst finishes', () => {
    const log = vi.fn()
    const preview = new GraphPreview()
    preview.run(graph([
      { id: 'start', type: 'event.start' },
      {
        id: 'spawn',
        type: 'particles.spawn',
        values: { kind: 'Fake', burst: 2 },
      },
      { id: 'done', type: 'particles.onFinished' },
      {
        id: 'print',
        type: 'action.log',
        values: { value: 'done' },
      },
    ], [
      'start.then -> spawn.run',
      'done.then -> print.run',
    ]), { log })

    expect(preview.effectCount).toBe(1)
    const spawned = preview.root.children.find(child => child.type === 'Group')
    expect(spawned).toBeDefined()
    expect(game.scene.children).toHaveLength(0)
    expect(game.world.entities.items.size).toBe(0)

    for (let i = 0; i < 4; i++)
      preview.update(0.1)
    expect(log).toHaveBeenCalledWith('done')
    expect(preview.effectCount).toBe(0)
  })

  it('drives Self as an effect: an empty Effect input is Self', () => {
    const preview = new GraphPreview()
    preview.run(graph([
      { id: 'start', type: 'event.start' },
      { id: 'stop', type: 'particles.stop' },
      {
        id: 'move',
        type: 'entity.setPosition',
        values: {
          position: [0, 5, 0],
        },
      },
    ], [
      'start.then -> stop.run',
      'stop.then -> move.run',
    ]), { selfEffect: 'Fake' })

    preview.update(0.1)
    const self = (preview as unknown as { effects: Map<string, ParticleEffectObject> }).effects.get(PREVIEW_SELF)!
    expect(self.playing).toBe(false)
    expect(self.instance.position.y).toBe(5)
  })

  it('logs instead of failing when there is no effect', () => {
    const log = vi.fn()
    const preview = new GraphPreview()
    preview.run(graph([
      { id: 'start', type: 'event.start' },
      { id: 'burst', type: 'particles.burst' },
    ], ['start.then -> burst.run']), { log })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no particle effect'))
  })

  it('keeps the last graph running when a new one has problems', () => {
    const preview = new GraphPreview()
    preview.run(graph([
      { id: 'start', type: 'event.start' },
    ], []), { selfEffect: 'Fake' })
    expect(() => preview.run(graph([
      { id: 'x', type: 'nope' },
    ], []))).toThrow()
    expect(preview.effectCount).toBe(1)
  })
})
