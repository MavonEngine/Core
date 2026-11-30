import type Game from '@mavonengine/core/Game'
import type { ImportedAsset, MaterialMap } from './shared'
import { compileMaterialGraph } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import { materialGraphs } from '@mavonengine/core/Graph/Material/MaterialGraphs'
import { defineClientPlugin, devPluginBase } from '@mavonengine/core/Plugins/types'
import { RepeatWrapping, SRGBColorSpace, Texture } from 'three'
import { dropHandler } from './drop'
import { mountPanel } from './panel'
import { openPreview } from './preview'
import { waitUntilServed } from './served'
import { hdriResource, importedAssets, importedResources, MATERIAL_MAPS, PACKAGE, SRGB_MAPS, textureResource } from './shared'

/** Textures already set up for tiling and color, so it happens once each */
const prepared = new WeakSet<Texture>()

/**
 * ambientCG's materials tile, and their color and emission maps are sRGB: the TextureLoader leaves both off. Set them
 * on the imports' textures that are loaded, which every Texture node sampling them picks up.
 */
export function prepareTextures(game: Pick<Game, 'resources'>, imported: ImportedAsset[]) {
  for (const entry of imported) {
    for (const map of Object.keys(MATERIAL_MAPS) as MaterialMap[]) {
      const item = game.resources.items[textureResource(entry.id, map)] as unknown
      if (!(item instanceof Texture) || prepared.has(item))
        continue
      item.wrapS = RepeatWrapping
      item.wrapT = RepeatWrapping
      if (SRGB_MAPS.includes(map))
        item.colorSpace = SRGBColorSpace
      item.needsUpdate = true
      prepared.add(item)
    }
  }
}

export default defineClientPlugin({
  name: 'ambientCG',

  // What earlier imports put in the public directory, loaded with the game, in dev and in a release
  assets: ctx => importedResources(importedAssets(ctx.options)),

  setup(ctx) {
    const imported = importedAssets(ctx.options)
    const prepare = () => prepareTextures(ctx.game, imported)
    prepare()
    ctx.game.resources.on('loaded', prepare)
  },

  editor(ctx) {
    // Imported while the editor is open: the options the page started with don't have them yet
    const imported = importedAssets(ctx.options)

    ctx.editor.addPanel({
      id: PACKAGE,
      title: 'ambientCG',
      location: 'bottom',
      order: 21,
      padded: false,
      mount: container => mountPanel(container, {
        base: devPluginBase(PACKAGE),
        imported: () => imported,
        preview: entry => openPreview(entry, {
          webgpu: ctx.game.renderer.isWebGPU,
          // A copy of its own, so the preview's sliders don't move the game's material. Loading the shared one first
          // fetches the graph, registers its subgraphs and waits for the textures
          material: async (e) => {
            await materialGraphs.load(e.graph!)
            return compileMaterialGraph(await materialGraphs.graph(e.graph!), {
              textures: (name) => {
                const item = ctx.game.resources.items[name] as unknown
                return item instanceof Texture
                  ? item
                  : undefined
              },
            })
          },
          environment: (e) => {
            const item = ctx.game.resources.items[hdriResource(e.id)] as unknown
            return item instanceof Texture
              ? item
              : undefined
          },
        }),
        // The scene explorer and properties refresh on this, like for the editor's own drops
        drop: dropHandler(ctx.game, () => ctx.editor.trigger('assetDropped')),
        async onImported(entry) {
          const index = imported.findIndex(existing => existing.id === entry.id)
          if (index >= 0)
            imported.splice(index, 1)
          imported.push(entry)
          await waitUntilServed(Object.values(entry.files))
          await ctx.game.resources.add(importedResources([entry]))
          prepareTextures(ctx.game, [entry])
          // The new graph, for the material graph pickers and the Graphs view
          await materialGraphs.refreshList()
        },
      }),
    })
  },
})
