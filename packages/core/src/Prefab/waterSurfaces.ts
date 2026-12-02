import type { Vector3 } from 'three'
import Game from '../Game'

/** A water surface, as what grows on the ground sees it: nothing grows below it */
export interface WaterSurface {
  surfaceAt(x: number, z: number): number | undefined
  /** Changes when the water moves or changes size */
  signature: string
}

/** What Water has that vegetation reads, by duck type, so vegetation only knows of water that's there */
interface WaterLike {
  surfaceAt?(x: number, z: number): number | undefined
  position?: Vector3
  props?: { shape?: unknown, followCamera?: boolean }
  garbageCollect?: boolean
}

/** The water surfaces in the world */
export function worldWaters(): WaterSurface[] {
  const out: WaterSurface[] = []
  for (const object of Game.instance().world?.entities.items.values() ?? []) {
    const water = object as WaterLike
    if (typeof water.surfaceAt === 'function' && !water.garbageCollect) {
      const p = water.props
      out.push({
        surfaceAt: water.surfaceAt.bind(object),
        signature: `${water.position?.toArray().join(',')}:${JSON.stringify(p?.shape)}:${p?.followCamera}`,
      })
    }
  }
  return out
}
