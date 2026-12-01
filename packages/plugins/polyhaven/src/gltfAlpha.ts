/*
 * Poly Haven's glTF downloads point every texture at a JPG, which has no alpha channel. A material that is cut out by
 * its base color's alpha (leaves, grass, petals) then draws its whole card, black around the shape. The same map as a
 * PNG has the alpha: these find the images that need it and point the glTF at the PNG instead.
 */

/** The part of a glTF's JSON this reads and changes */
export interface GltfJson {
  materials?: {
    alphaMode?: string
    alphaCutoff?: number
    pbrMetallicRoughness?: { baseColorTexture?: { index: number } }
  }[]
  textures?: { source?: number }[]
  images?: { uri?: string, mimeType?: string }[]
  [key: string]: unknown
}

/** An image to replace with the PNG of the same map */
export interface AlphaImage {
  /** Index in the glTF's images */
  image: number
  /** The JPG's path, as the .gltf refers to it */
  uri: string
  /** The PNG's path, next to the JPG */
  png: string
  /** Poly Haven's name of the map, e.g. `leaves_diff`: its key in the asset's file list */
  map: string
}

const JPG_RE = /\.jpe?g$/i

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The JPG base colors of the materials that use alpha, with the Poly Haven map each one is. A file name that isn't
 * `<id>_<map>_<resolution>.jpg` is left out, since there is no map to fetch the PNG of.
 *
 * `cutOut`: the asset is cut out though its glTF doesn't say so. Some (grass_bermuda_01) leave `alphaMode` out, opaque,
 * and only list an `Alpha` map among their files: their materials' base colors are taken as cut out too
 */
export function alphaImages(gltf: GltfJson, id: string, resolution: string, cutOut = false): AlphaImage[] {
  const nameRe = new RegExp(`^${escape(id)}_(\\w+)_${escape(resolution)}\\.jpe?g$`, 'i')
  const found = new Map<number, AlphaImage>()
  for (const material of gltf.materials ?? []) {
    if ((!material.alphaMode || material.alphaMode === 'OPAQUE') && !cutOut)
      continue
    const texture = material.pbrMetallicRoughness?.baseColorTexture?.index
    const image = texture === undefined
      ? undefined
      : gltf.textures?.[texture]?.source
    const uri = image === undefined
      ? undefined
      : gltf.images?.[image]?.uri
    if (image === undefined || !uri || !JPG_RE.test(uri) || found.has(image))
      continue
    const map = nameRe.exec(uri.split('/').pop()!)?.[1]
    if (map) {
      found.set(image, {
        image,
        uri,
        png: uri.replace(JPG_RE, '.png'),
        map,
      })
    }
  }
  return [
    ...found.values(),
  ]
}

/**
 * The glTF with `images` pointing at their PNGs. The materials using them are cut out at half alpha, instead of blended
 * (blended foliage sorts wrong, drawing leaves behind others in front of them) or opaque (see alphaImages' `cutOut`)
 */
export function withAlphaImages(gltf: GltfJson, images: AlphaImage[]): GltfJson {
  const patched = structuredClone(gltf)
  const indices = new Set(images.map(({ image }) => image))
  for (const { image, png } of images) {
    patched.images![image] = { ...patched.images![image], uri: png, mimeType: 'image/png' }
  }
  for (const material of patched.materials ?? []) {
    const texture = material.pbrMetallicRoughness?.baseColorTexture?.index
    const image = texture === undefined
      ? undefined
      : patched.textures?.[texture]?.source
    if (image !== undefined && indices.has(image) && material.alphaMode !== 'MASK') {
      material.alphaMode = 'MASK'
      material.alphaCutoff = 0.5
    }
  }
  return patched
}
