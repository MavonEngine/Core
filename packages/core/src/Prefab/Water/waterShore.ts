import type { Float, Vec3 } from '../../Shaders/Nodes/types'
import type { TerrainSurface } from '../../Terrain/terrainSurface'
import type { WaterUniforms } from './waterMaterial'
import * as tsl from 'three/tsl'
import { valueNoise2D } from '../../Shaders/Nodes/noise'
import { insideOutline } from './waterMaterial'

const { float, Fn, If, mix, smoothstep } = tsl

/**
 * How wet the ground at world `p` is from a water's waves, 0 – 1: soaked up to the water's wet line (as high as its
 * waves have reached lately, see Water's `wetLine`: up at once when they grow, down slowly when they calm), a little
 * higher or lower along the shore, fading just above it. So the wet band stays dark while the waves come and go over
 * it, and everything under the water is wet too. Only inside the water's outline
 */
export function shoreWetness(u: WaterUniforms, p: Vec3): Float {
  return Fn(() => {
    const wet = float(0).toVar()
    const above = p.y.sub(u.level).toVar()
    // All the way down: ground under the water is wet too (a lower limit left a line on the lake bed)
    If(above.lessThan(u.wetLine.mul(2).add(0.6)).and(insideOutline(u, p.xz)), () => {
      // Not ruler-straight: higher where the shore catches more of the waves, lower where less
      const line = u.wetLine.mul(valueNoise2D(p.xz.mul(0.35)).mul(0.5).add(0.75)).add(0.03)
      wet.assign(float(1).sub(smoothstep(line, line.add(0.18), above)))
    })
    return wet
  })()
}

/** Wet ground: darker (water fills its pores) and glossier (a film of it on top) */
export function wetSurface(surface: TerrainSurface, wet: Float): TerrainSurface {
  return {
    color: surface.color.mul(mix(float(1), float(0.5), wet)),
    roughness: mix(surface.roughness, float(0.18), wet),
  }
}
