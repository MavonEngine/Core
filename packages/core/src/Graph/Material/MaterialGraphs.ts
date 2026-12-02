import type { Material, Mesh } from 'three'
import type { GraphData, GraphParameter, GraphValue } from '../types'
import type { CompiledMaterial } from './compileMaterialGraph'
import { Texture } from 'three'
import Game from '../../Game'
import { GRAPHS_LIST_PATH } from '../../Plugins/types'
import { loadSubgraphs, registerSubgraph } from '../Nodes/subgraph'
import { graphUrl, parseGraphData } from '../types'
import { compileMaterialGraph, parameterValue, registerMaterialSubgraph } from './compileMaterialGraph'

/** A graph from the dev server or the release, named as asked for (a plugin's file only has its part of the name) */
export async function fetchGraph(name: string): Promise<GraphData> {
  const response = await fetch(graphUrl(name), { cache: 'no-store' })
  if (!response.ok)
    throw new Error(`Could not load graph ${name}: ${response.status} ${response.statusText}`)
  return {
    ...parseGraphData(await response.json(), name),
    name,
  }
}

/** Register a function graph as a node, with its TSL implementation for a material one */
export function registerGraphAsSubgraph(name: string, graph: GraphData) {
  if (graph.kind === 'material')
    registerMaterialSubgraph(name, graph)
  else
    registerSubgraph(name, graph)
}

export interface GraphListing {
  /** `lava`, or `@acme/water:ocean` for a plugin's */
  name: string
  kind: GraphData['kind']
  /** The plugin that ships it. Plugins' graphs can't be saved over, only copied into the project */
  plugin?: string
  /** A function graph (it has Graph Outputs): used as a node in other graphs, not on its own */
  function?: boolean
}

interface Entry {
  graph: GraphData
  compiled: CompiledMaterial
}

/** Values a mesh gives some of its graph's parameters, instead of their defaults */
export type ParameterOverrides = Record<string, GraphValue>

interface User {
  overrides: ParameterOverrides
  /** Its own material, while it has overrides and the graph is loaded */
  own?: CompiledMaterial
}

function hasOverrides(overrides: ParameterOverrides): boolean {
  return Object.keys(overrides).length > 0
}

/**
 * The project's material graphs on the client: loaded from `graphs/<name>.graph.json`, compiled once and shared by
 * every mesh that uses them. Changing a graph (`set()`, as the editor does) swaps the new material onto those meshes.
 * A mesh that sets some of the graph's parameters (`setParameters()`, e.g. its tiling) gets a material of its own.
 */
export class MaterialGraphLibrary {
  private entries = new Map<string, Entry>()
  private loading = new Map<string, Promise<Entry>>()
  private users = new Map<string, Map<Mesh, User>>()
  private listeners = new Set<() => void>()
  private listing: GraphListing[] = []

  /** The graphs the dev server knows of, after `refreshList()`. Empty in a release */
  get list(): GraphListing[] {
    return this.listing
  }

  /**
   * Ask the dev server which graphs the project has, and make its function graphs usable as nodes (subgraphs), so the
   * editor offers them
   */
  async refreshList(): Promise<GraphListing[]> {
    try {
      const response = await fetch(GRAPHS_LIST_PATH, { cache: 'no-store' })
      if (response.ok)
        this.listing = ((await response.json()) as { graphs: GraphListing[] }).graphs
    }
    catch {
      // Not the dev server
    }
    await Promise.all(this.listing.filter(graph => graph.function).map(async (listing) => {
      try {
        registerGraphAsSubgraph(listing.name, await fetchGraph(listing.name))
      }
      catch {
        // A broken subgraph: the graphs using it report its nodes as unknown
      }
    }))
    this.changed()
    return this.listing
  }

  /** Called when a graph is compiled again or the list changes */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed() {
    this.listeners.forEach(listener => listener())
  }

  /** A texture from the game's resources, by name */
  private texture(name: string): Texture | undefined {
    const item = Game.instance().resources.items[name] as unknown
    return item instanceof Texture
      ? item
      : undefined
  }

  /**
   * A material of `graph` of its own, with the game's textures, used by no mesh: for a preview that changes its
   * parameters without changing the scene. Dispose its material when done with it. Throws when it doesn't compile
   */
  compile(graph: GraphData, parameters?: ParameterOverrides): CompiledMaterial {
    return compileMaterialGraph(graph, {
      textures: name => this.texture(name),
      parameters,
    })
  }

  /** The compiled graph, fetched and compiled on first use */
  async load(name: string): Promise<CompiledMaterial> {
    return (await this.entry(name)).compiled
  }

  /** The graph's data if it is loaded already (`load()`, `apply()`), as last loaded or set */
  loaded(name: string): GraphData | undefined {
    return this.entries.get(name)?.graph
  }

  /** The graph's data as last loaded or set. Not compiled: it can be any graph, a subgraph or a logic graph too */
  async graph(name: string): Promise<GraphData> {
    return this.entries.get(name)?.graph ?? fetchGraph(name)
  }

  private entry(name: string): Promise<Entry> {
    const entry = this.entries.get(name)
    if (entry)
      return Promise.resolve(entry)

    let pending = this.loading.get(name)
    if (!pending) {
      pending = (async () => {
        const graph = await fetchGraph(name)
        await loadSubgraphs(graph, fetchGraph, registerGraphAsSubgraph)
        await Game.instance().resourcesReady()
        const loaded = {
          graph,
          compiled: this.compile(graph),
        }
        this.entries.set(name, loaded)
        return loaded
      })().finally(() => this.loading.delete(name))
      this.loading.set(name, pending)
    }
    return pending
  }

  /**
   * Compile `graph` as `name` and put it on every mesh using that graph. Throws when it doesn't compile, leaving the
   * meshes as they were.
   */
  set(name: string, graph: GraphData): CompiledMaterial {
    const compiled = this.compile(graph)
    const previous = this.entries.get(name)
    this.entries.set(name, { graph, compiled })
    for (const [mesh, user] of this.users.get(name) ?? [])
      this.dress(mesh, user, graph, compiled, true)
    previous?.compiled.material.dispose()
    this.changed()
    return compiled
  }

  /**
   * Draw `mesh` with the graph's material, and keep it on the graph's latest version. With `overrides` it gets a
   * material of its own with those parameter values. Resolves to the material, or rejects when the graph can't be
   * loaded (the mesh keeps its material then).
   */
  async apply(mesh: Mesh, name: string, overrides: ParameterOverrides = {}): Promise<Material> {
    this.release(mesh)
    const users = this.users.get(name) ?? new Map<Mesh, User>()
    const user: User = {
      overrides: { ...overrides },
    }
    users.set(mesh, user)
    this.users.set(name, users)
    try {
      const entry = await this.entry(name)
      // Released or moved to another graph while loading
      if (this.users.get(name)?.get(mesh) === user)
        this.dress(mesh, user, entry.graph, entry.compiled, false)
      return mesh.material as Material
    }
    catch (err) {
      if (users.get(mesh) === user)
        users.delete(mesh)
      throw err
    }
  }

  /**
   * Set the values `mesh` gives its graph's parameters, replacing the ones it gave before. Without any it shares the
   * graph's material again. Changing values of a mesh that has some already only updates its uniforms
   */
  setParameters(mesh: Mesh, overrides: ParameterOverrides): void {
    const name = this.graphOf(mesh)
    const user = name && this.users.get(name)?.get(mesh)
    if (!name || !user)
      return
    user.overrides = { ...overrides }
    const entry = this.entries.get(name)
    // Still loading: apply() uses the new values
    if (entry)
      this.dress(mesh, user, entry.graph, entry.compiled, false)
  }

  /** The values `mesh` gives its graph's parameters */
  parametersOf(mesh: Mesh): ParameterOverrides {
    for (const users of this.users.values()) {
      const user = users.get(mesh)
      if (user)
        return { ...user.overrides }
    }
    return {}
  }

  /**
   * Put the right material on a mesh of a loaded graph: the shared one, or its own with its overrides. Its own is
   * compiled again when `recompile` (the graph changed) or it had none, otherwise only its uniforms change
   */
  private dress(mesh: Mesh, user: User, graph: GraphData, shared: CompiledMaterial, recompile: boolean) {
    if (!hasOverrides(user.overrides)) {
      user.own?.material.dispose()
      user.own = undefined
      mesh.material = shared.material
      return
    }

    if (user.own && !recompile) {
      for (const parameter of graph.parameters)
        this.setUniform(user.own, parameter, user.overrides[parameter.name] ?? parameter.default)
      return
    }

    const previous = user.own
    try {
      user.own = this.compile(graph, user.overrides)
      mesh.material = user.own.material
    }
    catch {
      // The graph compiled for the shared material, so this only fails on odd override values
      user.own = undefined
      mesh.material = shared.material
    }
    previous?.material.dispose()
  }

  private setUniform(compiled: CompiledMaterial, parameter: GraphParameter, value: GraphValue) {
    const uniform = compiled.parameters[parameter.name]
    if (uniform)
      uniform.value = parameterValue(parameter, value)
  }

  /**
   * Stop keeping `mesh` on a graph. Its material stays until changed, except a material of its own: that is disposed
   * and the graph's shared one put on instead
   */
  release(mesh: Mesh) {
    for (const [name, users] of this.users) {
      const user = users.get(mesh)
      if (!user)
        continue
      users.delete(mesh)
      if (user.own) {
        if (mesh.material === user.own.material)
          mesh.material = this.entries.get(name)?.compiled.material ?? mesh.material
        user.own.material.dispose()
      }
    }
  }

  /** The graph `mesh` uses, if any */
  graphOf(mesh: Mesh): string | undefined {
    for (const [name, users] of this.users) {
      if (users.has(mesh))
        return name
    }
    return undefined
  }
}

/** The game's material graphs */
export const materialGraphs = new MaterialGraphLibrary()
