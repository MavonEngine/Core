import type { NodeDefinition, NodeEvalContext, NodeRunContext, PortSpec } from '../Graph/NodeRegistry'
import type { GraphData, GraphKind, GraphValue } from '../Graph/types'
import type { ParticleEffectObject, ParticleHost } from './ParticleEffectObject'
import { getNode, registerNode } from '../Graph/NodeRegistry'
import { asFloat, asVector } from '../Graph/Nodes/values'
import { PARTICLES_FINISHED, sceneParticles } from './ParticleEffectObject'

/*
 * Logic graph nodes for particle effects: spawn one, play, stop or burst one placed in the scene (or spawned), and
 * hear when one has finished. Client only: the server draws no particles. An Effect input left empty is the graph's
 * Self, so a Logic Graph object targeting a Particle Effect drives it without wiring.
 */

const LOGIC: GraphKind[] = ['logic']
/** The nodes' category in the editor's node list */
export const PARTICLES = 'Particles'
const exec: PortSpec = { type: 'exec', label: '' }
const run = { run: exec }
const then = { then: exec }
const effectInput: PortSpec = { type: 'entity', label: 'Effect', default: '' }

/** The preview's host in the graph editor, the scene's otherwise */
function host(context: NodeEvalContext): ParticleHost {
  return (context.services?.particles as ParticleHost | undefined) ?? sceneParticles
}

/** The effect an Effect input names, Self when it is empty */
function target(inputs: Record<string, GraphValue>, context: NodeEvalContext): ParticleEffectObject | undefined {
  const id = String(inputs.effect ?? '') || context.self?.id
  return id
    ? host(context).find(id)
    : undefined
}

/** A step acting on one effect, which logs when there is none */
function action(type: string, label: string, description: string, inputs: Record<string, PortSpec>, act: (object: ParticleEffectObject, inputs: Record<string, GraphValue>, context: NodeRunContext) => void): NodeDefinition {
  return {
    type: `particles.${type}`,
    label,
    category: PARTICLES,
    description: `${description}. Client only`,
    kinds: LOGIC,
    inputs: {
      ...run,
      effect: effectInput,
      ...inputs,
    },
    outputs: then,
    run: (values, context) => {
      const object = target(values, context)
      if (object)
        act(object, values, context)
      else
        context.log(`${label}: no particle effect "${String(values.effect ?? '') || context.self?.id || ''}"`)
    },
  }
}

export const PARTICLE_NODES: NodeDefinition[] = [
  {
    type: 'particles.spawn',
    label: 'Spawn Effect',
    category: PARTICLES,
    description: 'Start a particle effect at a position, not part of the scene. Burst 0 plays it until Stop Effect or Remove Effect; more lets out that many particles once and removes it when they are gone. Collider lets its bouncing particles hit the scene\'s colliders. Client only',
    kinds: LOGIC,
    settings: {
      kind: { type: 'string', label: 'Effect', default: 'Smoke' },
    },
    inputs: {
      ...run,
      position: {
        type: 'vec3',
        label: 'Position',
        default: [0, 0, 0],
      },
      burst: { type: 'int', label: 'Burst', default: 0 },
      collider: { type: 'bool', label: 'Collider', default: false },
    },
    outputs: {
      ...then,
      effect: { type: 'entity', label: 'Effect' },
    },
    run: (inputs, context) => {
      const kind = String(context.values.kind ?? 'Smoke')
      const object = host(context).spawn(kind, asVector(inputs.position, 3), Math.max(0, Math.floor(asFloat(inputs.burst))), { collider: !!inputs.collider })
      if (!object)
        context.log(`Spawn Effect: there is no particle effect named "${kind}"`)
      return {
        outputs: { effect: object?.id ?? '' },
      }
    },
  },
  action('play', 'Play Effect', 'Let a particle effect out new particles again', {}, object => object.play()),
  action('stop', 'Stop Effect', 'No new particles: the ones out decay, or with Clear go at once', {
    clear: { type: 'bool', label: 'Clear', default: false },
  }, (object, inputs) => object.stop(!!inputs.clear)),
  action('burst', 'Burst Effect', 'Let out a number of particles at once, playing or not', {
    count: { type: 'int', label: 'Count', default: 10 },
  }, (object, inputs) => object.burst(Math.max(0, Math.floor(asFloat(inputs.count))))),
  action('remove', 'Remove Effect', 'Remove an effect a Spawn Effect started. One placed in the scene stays: stop it instead', {}, (object, _, context) => {
    if (object.spawned)
      object.destroy()
    else
      context.log(`Remove Effect: ${object.id} is part of the scene, stop it instead`)
  }),
  {
    type: 'particles.state',
    label: 'Effect State',
    category: PARTICLES,
    description: 'Whether a particle effect is playing, and whether any of its particles are still out. Client only',
    kinds: LOGIC,
    inputs: { effect: effectInput },
    outputs: {
      playing: { type: 'bool', label: 'Playing' },
      alive: { type: 'bool', label: 'Particles Out' },
    },
    eval: (inputs, context) => {
      const object = target(inputs, context)
      return { playing: object?.playing ?? false, alive: object?.alive ?? false }
    },
  },
  {
    type: 'particles.onFinished',
    label: 'On Effect Finished',
    category: PARTICLES,
    description: 'When a stopped or bursting particle effect\'s last particle is gone: the one picked, or any with none picked. Client only',
    kinds: LOGIC,
    trigger: PARTICLES_FINISHED,
    settings: {
      effect: { type: 'entity', label: 'Effect', default: '' },
    },
    inputs: {},
    outputs: {
      ...then,
      effect: { type: 'entity', label: 'Effect' },
    },
    run: (_, { event, values }) => {
      const want = String(values.effect ?? '')
      if (want && want !== event.effect)
        return false
      return {
        outputs: { effect: event.effect ?? '' },
      }
    },
  },
]

/** Whether a graph uses any node of the Particles category, the engine's or a plugin's */
export function usesParticleNodes(graph: Pick<GraphData, 'nodes'>): boolean {
  return graph.nodes.some(node => getNode(node.type)?.category === PARTICLES)
}

/** Registering again replaces them */
export function registerParticleNodes() {
  for (const node of PARTICLE_NODES)
    registerNode(node)
}
