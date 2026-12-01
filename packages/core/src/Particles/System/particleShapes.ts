import type { Node } from 'three/webgpu'
import { cameraProjectionMatrix, float, smoothstep, uv } from 'three/tsl'

/**
 * 1 / tan(fov / 2) of the camera drawing: its projection's [1][1], as three's own Background reads it. An attenuated
 * point size (`sizeAttenuation: true`) times this is a size in world units, for any field of view
 */
export const focalScale = (cameraProjectionMatrix as unknown as { element(i: number): { element(i: number): Node<'float'> } }).element(1).element(1)

/**
 * A round particle: 1 in the middle, 0 at the edge of its quad. `hardness` (0 – 1) is how far out it stays full before
 * fading: 0 a soft glow, near 1 a crisp dot
 */
export function softDisc(hardness = 0.2): Node<'float'> {
  const inner = float(0.5).mul(Math.min(0.99, Math.max(0, hardness)))
  return smoothstep(float(0.5), inner, uv().sub(0.5).length()) as unknown as Node<'float'>
}
