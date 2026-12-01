import type { Object3D } from 'three'
import { Mesh } from 'three'

/*
 * A model's pieces: the separate things it holds side by side, e.g. a pack of 21 grass clumps, rather than the parts of
 * one thing (a tree's trunk and leaves) — which only the user can tell apart, so the editor asks.
 */

function hasMesh(object: Object3D): boolean {
  let found = false
  object.traverse((o) => {
    if (o instanceof Mesh)
      found = true
  })
  return found
}

/**
 * The model's top-level pieces holding meshes: the children of its root, through any chain of single children (a
 * glTF's scene often wraps everything in one node). Fewer than 2: it's one piece and can't be split
 */
export function modelPieces(model: Object3D): Object3D[] {
  let node = model
  while (node.children.length === 1 && !(node instanceof Mesh))
    node = node.children[0]!
  if (node instanceof Mesh)
    return []
  const pieces = node.children.filter(hasMesh)
  return pieces.length >= 2
    ? pieces
    : []
}
