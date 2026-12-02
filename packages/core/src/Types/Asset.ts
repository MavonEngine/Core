/**
 * `hdrTexture` is an equirectangular HDR environment map, a `.hdr` (Radiance) or `.exr` (OpenEXR) file, loaded ready to
 * be a scene's environment or background
 */
export type AssetType = 'cubeTexture' | 'texture' | 'hdrTexture' | 'gltfModel' | 'sound' | 'svg' | 'font'

export interface Asset {
  name: string
  type: AssetType
  path: string[] | string
}
