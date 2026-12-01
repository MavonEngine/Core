import type { GltfJson } from '../src/gltfAlpha'
import { describe, expect, it } from 'vitest'
import { alphaImages, withAlphaImages } from '../src/gltfAlpha'

function tree(): GltfJson {
  return {
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
        },
      },
      {
        alphaMode: 'BLEND',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 1 },
        },
      },
      {
        alphaMode: 'MASK',
        alphaCutoff: 0.3,
        pbrMetallicRoughness: {
          baseColorTexture: { index: 2 },
        },
      },
      // Its own name, not Poly Haven's: there is no map to fetch
      {
        alphaMode: 'BLEND',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 3 },
        },
      },
    ],
    textures: [
      { source: 0 },
      { source: 1 },
      { source: 2 },
      { source: 3 },
    ],
    images: [
      { uri: 'textures/tree_trunk_diff_1k.jpg', mimeType: 'image/jpeg' },
      { uri: 'textures/tree_leaves_diff_1k.jpg', mimeType: 'image/jpeg' },
      { uri: 'textures/tree_diff_1k.jpg', mimeType: 'image/jpeg' },
      { uri: 'textures/whatever.jpg', mimeType: 'image/jpeg' },
    ],
  }
}

describe('alphaImages', () => {
  it('finds the JPG base colors of the materials using alpha, with their map', () => {
    expect(alphaImages(tree(), 'tree', '1k')).toEqual([
      {
        image: 1,
        uri: 'textures/tree_leaves_diff_1k.jpg',
        png: 'textures/tree_leaves_diff_1k.png',
        map: 'leaves_diff',
      },
      {
        image: 2,
        uri: 'textures/tree_diff_1k.jpg',
        png: 'textures/tree_diff_1k.png',
        map: 'diff',
      },
    ])
  })

  it('takes opaque materials as cut out when the asset has an Alpha map', () => {
    expect(alphaImages(tree(), 'tree', '1k', true).map(i => i.image)).toEqual([0, 1, 2])
  })
})

describe('withAlphaImages', () => {
  it('cuts out an opaque material whose base color it points at the PNG', () => {
    const gltf = tree()
    const patched = withAlphaImages(gltf, alphaImages(gltf, 'tree', '1k', true))
    expect(patched.images![0]!.uri).toBe('textures/tree_trunk_diff_1k.png')
    expect(patched.materials![0]).toMatchObject({ alphaMode: 'MASK', alphaCutoff: 0.5 })
  })

  it('points the images at the PNGs and cuts blended materials out', () => {
    const gltf = tree()
    const patched = withAlphaImages(gltf, alphaImages(gltf, 'tree', '1k'))
    expect(patched.images![1]).toEqual({ uri: 'textures/tree_leaves_diff_1k.png', mimeType: 'image/png' })
    expect(patched.images![2]!.uri).toBe('textures/tree_diff_1k.png')
    expect(patched.images![0]!.uri).toBe('textures/tree_trunk_diff_1k.jpg')
    expect(patched.materials![1]).toMatchObject({ alphaMode: 'MASK', alphaCutoff: 0.5 })
    // A cut-out keeps its own cutoff; a material that wasn't fixed stays blended
    expect(patched.materials![2]).toMatchObject({ alphaMode: 'MASK', alphaCutoff: 0.3 })
    expect(patched.materials![3]!.alphaMode).toBe('BLEND')
    // The original is left as it was
    expect(gltf.images![1]!.uri).toBe('textures/tree_leaves_diff_1k.jpg')
  })
})
