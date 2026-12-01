import type { Node } from 'three/webgpu'
import { Fn } from 'three/tsl'
import { NodeMaterial, QuadMesh, RendererUtils } from 'three/webgpu'

/** A full-screen pass's material: its colour from `fragment`, built in a function so it may declare variables and loops */
export function quadMaterial(fragment: () => Node): NodeMaterial {
  const material = new NodeMaterial()
  material.fragmentNode = Fn(fragment)() as Node<'vec4'>
  material.depthTest = false
  material.depthWrite = false
  material.fog = false
  material.lights = false
  return material
}

const quad = new QuadMesh(undefined as unknown as NodeMaterial)
let state = {} as ReturnType<typeof RendererUtils.resetRendererState>

/**
 * `material` drawn over all of `target`, cleared first. Also safe from inside another render (a node's updateBefore in
 * the render pipeline): the renderer's state is reset around it and put back after, as three's own passes do
 */
export function drawQuad(renderer: Parameters<typeof RendererUtils.resetRendererState>[0], material: NodeMaterial, target: Parameters<typeof renderer.setRenderTarget>[0]): void {
  state = RendererUtils.resetRendererState(renderer, state)
  renderer.autoClear = true
  quad.material = material
  renderer.setRenderTarget(target)
  quad.render(renderer)
  RendererUtils.restoreRendererState(renderer, state)
}
