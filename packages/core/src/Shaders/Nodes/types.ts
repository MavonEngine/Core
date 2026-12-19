import type { Node } from 'three/webgpu'

/*
 * Short names for TSL nodes by their shader type, for the parameters and results of shader functions:
 * three's TypeScript types give a node its maths and swizzles (`.mul()`, `.xz`) from its type.
 */

export type Float = Node<'float'>
export type Int = Node<'int'>
export type Uint = Node<'uint'>
export type Bool = Node<'bool'>
export type Vec2 = Node<'vec2'>
export type Vec3 = Node<'vec3'>
export type Vec4 = Node<'vec4'>

/**
 * `node` as a `T` node for TypeScript only, where TSL takes it but three's types don't say so: an int compared with a
 * float uniform, `notEqual()` on two bools. The shader is the same: the node isn't converted
 */
export function retype<T extends string>(node: Node): Node<T> {
  return node as unknown as Node<T>
}
