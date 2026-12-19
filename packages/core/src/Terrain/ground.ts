import type { Matrix4 } from 'three'
import type Terrain from './Terrain'
import { Vector3 } from 'three'
import BaseGame from '../BaseGame'

/*
 * The ground from the terrains in the world, for what stands on it (grass): its height at a point, and whether it has
 * changed. Terrains are expected to stand upright (turned about y, scaled): their heights are sampled straight down.
 */

/** The terrains in the game's world, by duck type so this doesn't load the terrain's rendering */
export function worldTerrains(): Terrain[] {
  const out: Terrain[] = []
  for (const object of BaseGame.instance().world?.entities.items.values() ?? []) {
    const t = object as Partial<Terrain>
    if (t.heightmap && typeof t.toLocal === 'function' && t.instance && !(object as { garbageCollect?: boolean }).garbageCollect)
      out.push(object as Terrain)
  }
  return out
}

/** Changes when a terrain comes, goes, is moved or reshaped: compare to see whether the ground moved */
export function groundSignature(terrains = worldTerrains()): string {
  return terrains.map((t) => {
    t.instance.updateMatrixWorld()
    return `${t.id}:${t.version}:${t.heightmap.size}:${t.heightmap.resolution}:${t.instance.matrixWorld.elements.map(e => e.toFixed(3)).join(',')}`
  }).join('|')
}

const _p = new Vector3()
/** How far (in a terrain's own units) off a terrain's edge a point still stands on it, at the edge's height */
const OVERHANG = 1

/** Samples the ground fast: the terrains' matrices are taken once, when it's made */
export class GroundSampler {
  private readonly entries: { terrain: Terrain, matrix: Matrix4, inverse: Matrix4, half: number }[]

  constructor(terrains = worldTerrains()) {
    this.entries = terrains.map((terrain) => {
      terrain.instance.updateMatrixWorld()
      const matrix = terrain.instance.matrixWorld.clone()
      return {
        terrain,
        matrix,
        inverse: matrix.clone().invert(),
        half: terrain.heightmap.size / 2,
      }
    })
  }

  get empty(): boolean {
    return this.entries.length === 0
  }

  /**
   * The highest terrain's surface at world (x, z), or undefined where there is none. A point just off every terrain
   * (within OVERHANG of one's edge) stands at that edge's height: what's laid out on a terrain's square may root a
   * little over it (a grass blade drawn into its clump), and would drop to no ground there
   */
  heightAt(x: number, z: number): number | undefined {
    let best: number | undefined
    let beside: number | undefined
    let nearest = OVERHANG
    for (const { terrain, matrix, inverse, half } of this.entries) {
      _p.set(x, 0, z).applyMatrix4(inverse)
      const over = Math.max(Math.abs(_p.x) - half, Math.abs(_p.z) - half)
      if (over > nearest || (over > 0 && best !== undefined))
        continue
      _p.x = Math.min(half, Math.max(-half, _p.x))
      _p.z = Math.min(half, Math.max(-half, _p.z))
      _p.y = terrain.heightmap.sample(_p.x, _p.z)
      _p.applyMatrix4(matrix)
      if (over > 0) {
        nearest = over
        beside = _p.y
      }
      else if (best === undefined || _p.y > best) {
        best = _p.y
      }
    }
    return best ?? beside
  }
}
