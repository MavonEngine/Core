import type { TslNode } from '../../Graph/Material/tslNodes'
import type { WaterUniforms } from './waterMaterial'
import * as tsl from 'three/tsl'
import { insideOutline } from './waterMaterial'

// TSL, untyped: three checks the shaders' types as it builds them; its TypeScript types are stricter than useful here
const { dot, float, Fn, If, mix, sin, smoothstep } = tsl as any
type N = any

/**
 * Moments back (s) the waves are looked at, and how much each counts: the recent more. Spread over about 20 s, so
 * the wetness is how often the water has covered a spot lately, which a single wave hardly changes
 */
const HISTORY: [number, number][] = [
  [0, 1],
  [0.9, 0.97],
  [1.9, 0.94],
  [3.1, 0.9],
  [4.4, 0.86],
  [5.9, 0.81],
  [7.6, 0.75],
  [9.5, 0.68],
  [11.7, 0.6],
  [14.2, 0.5],
  [17, 0.4],
  [20, 0.3],
]
const WEIGHTS = HISTORY.reduce((sum, [, weight]) => sum + weight, 0)

/**
 * How wet the ground at world `p` is from a water's waves, 0 – 1: by how often the waves have covered it over the
 * last 20 seconds or so, the recent more. Where they reach often it's soaked, where only now and then damp, so the
 * wet band moves slowly, up and down with the sea as a whole rather than with each wave. Only near the waterline and
 * inside the water's outline
 */
export function shoreWetness(u: WaterUniforms, p: N): TslNode {
  return Fn(() => {
    const wet = float(0).toVar()
    // How high the waves reach above the calm level
    const crest = u.waves.reduce((sum: N, wave) => sum.add(wave.z), float(0)).toVar()
    const above = p.y.sub(u.level).toVar()
    If(above.greaterThan(-0.5).and(above.lessThan(crest.mul(2).add(0.6))).and(insideOutline(u, p.xz)), () => {
      const covered = float(0).toVar()
      for (const [ago, weight] of HISTORY) {
        const surface = u.waves.reduce((sum: N, wave, i) => sum.add(wave.z.mul(sin(wave.w.mul(dot(wave.xy, p.xz)).sub(u.phases[i]!.sub(u.speeds[i]!.mul(ago)))))), u.level)
        covered.addAssign(smoothstep(-0.08, 0.06, surface.sub(p.y)).mul(weight))
      }
      // Covered a third of the time or more: soaked
      wet.assign(smoothstep(0.02, 0.35, covered.div(WEIGHTS)))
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
