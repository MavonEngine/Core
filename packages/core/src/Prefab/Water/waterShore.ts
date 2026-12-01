import type { TslNode } from '../../Graph/Material/tslNodes'
import type { WaterUniforms } from './waterMaterial'
import * as tsl from 'three/tsl'
import { insideOutline } from './waterMaterial'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const { dot, float, Fn, If, max, mix, sin, smoothstep } = tsl as any
type N = any

/**
 * Seconds back the waves are looked at, and how wet what they reached then still is: the ground stays wet over
 * several waves and dries back slowly, over about 25 seconds after the water last reached it
 */
const TRAIL: [number, number][] = [
  [0, 1],
  [1, 0.97],
  [2.2, 0.93],
  [3.6, 0.88],
  [5.3, 0.82],
  [7.4, 0.74],
  [10, 0.64],
  [13, 0.52],
  [16.5, 0.38],
  [20, 0.24],
  [24, 0.1],
]

/**
 * How wet the ground at world `p` is from a water's waves, 0 – 1: soaked where they cover it now, and where they
 * reached in the last few seconds, drying the longer ago that was, so a wet band follows each wave as it rolls back
 * down the shore. Damp up to about where the crests reach. Only near the waterline and inside the water's outline
 */
export function shoreWetness(u: WaterUniforms, p: N): TslNode {
  return Fn(() => {
    const wet = float(0).toVar()
    // How high the waves reach above the calm level
    const crest = u.waves.reduce((sum: N, wave) => sum.add(wave.z), float(0)).toVar()
    const above = p.y.sub(u.level).toVar()
    If(above.greaterThan(-0.5).and(above.lessThan(crest.mul(2).add(0.6))).and(insideOutline(u, p.xz)), () => {
      for (const [ago, left] of TRAIL) {
        const surface = u.waves.reduce((sum: N, wave, i) => sum.add(wave.z.mul(sin(wave.w.mul(dot(wave.xy, p.xz)).sub(u.phases[i]!.sub(u.speeds[i]!.mul(ago)))))), u.level)
        wet.assign(max(wet, smoothstep(-0.06, 0.04, surface.sub(p.y)).mul(left)))
      }
      wet.assign(max(wet, float(1).sub(smoothstep(0, crest.add(0.15), above)).mul(0.4)))
    })
    return wet
  })()
}

/** Wet ground: darker (water fills its pores) and glossier (a film of it on top) */
export function wetSurface(surface: { color: TslNode, roughness: TslNode }, wet: TslNode): { color: TslNode, roughness: TslNode } {
  return {
    color: surface.color.mul(mix(float(1), float(0.5), wet)),
    roughness: mix(surface.roughness, float(0.18), wet),
  }
}
