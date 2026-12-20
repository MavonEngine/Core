import type Game from '@mavonengine/core/Game'
import type { ClientPluginContext } from '@mavonengine/core/Plugins/types'
import type { Object3D } from 'three'
import type { ImportedAsset } from './shared'
import { loadModelLod } from '@mavonengine/core/AutoLod/instancedLod'
import { modelLodSettings, onModelLodSettings, setModelLodSettings } from '@mavonengine/core/AutoLod/modelLodSettings'
import { compileMaterialGraph } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import { materialGraphs } from '@mavonengine/core/Graph/Material/MaterialGraphs'
import { defineClientPlugin, devPluginBase } from '@mavonengine/core/Plugins/types'
import { RepeatWrapping, SRGBColorSpace, Texture } from 'three'
import { dropHandler } from './drop'
import { mountPanel } from './panel'
import { openPreview } from './preview'
import { hdriResource, importedAssets, importedResources, modelResource, PACKAGE, TEXTURE_MAPS, textureResource } from './shared'

/** Textures already set up for tiling and color, so it happens once each */
const prepared = new WeakSet<Texture>()

/**
 * Poly Haven's textures tile, and their base color is sRGB: the TextureLoader leaves both off. Set them on the
 * imports' textures that are loaded, which every Texture node sampling them picks up.
 */
export function prepareTextures(game: Pick<Game, 'resources'>, imported: ImportedAsset[]) {
  for (const entry of imported) {
    if (entry.kind !== 'textures')
      continue
    for (const map of Object.keys(TEXTURE_MAPS) as (keyof typeof TEXTURE_MAPS)[]) {
      const item = game.resources.items[textureResource(entry.id, map)] as unknown
      if (!(item instanceof Texture) || prepared.has(item as Texture))
        continue
      item.wrapS = RepeatWrapping
      item.wrapT = RepeatWrapping
      if (map === 'diff')
        item.colorSpace = SRGBColorSpace
      item.needsUpdate = true
      prepared.add(item as Texture)
    }
  }
}

/** The imports the game has, those it started with and those since: what the panel lists */
let imported: ImportedAsset[] = []
/** Called when one comes in, to show it */
const listeners = new Set<() => void>()

/** Load an import into the running game: its resources, its textures set up, its graph listed */
async function loadImport(ctx: ClientPluginContext, entry: ImportedAsset) {
  const index = imported.findIndex(existing => existing.id === entry.id)
  if (index >= 0)
    imported.splice(index, 1)
  imported.push(entry)
  await ctx.game.resources.add(importedResources([entry], path => ctx.assetUrl(path)))
  prepareTextures(ctx.game, [entry])
  // The new graph, for the material graph pickers and the Graphs view
  await materialGraphs.refreshList()
  listeners.forEach(listener => listener())
}

export default defineClientPlugin({
  name: 'Poly Haven',

  // What earlier imports put in the public directory, loaded with the game, in dev and in a release
  assets: ctx => importedResources(importedAssets(ctx.options), path => ctx.assetUrl(path)),

  setup(ctx) {
    imported = importedAssets(ctx.options)
    const prepare = () => prepareTextures(ctx.game, imported)
    prepare()
    ctx.game.resources.on('loaded', prepare)

    // Imported by a tool (polyhaven_import over MCP) while the game is open: loaded like the panel's own imports
    ctx.onDevMessage('imported', (entry: ImportedAsset) => {
      loadImport(ctx, entry).catch(err => ctx.logger?.warn(`Poly Haven: could not load ${entry?.id}: ${(err as Error).message}`))
    })
    // Imports the dev server fetched again, which this machine didn't have: on a fresh clone, or after a pull
    ctx.onDevMessage('restored', (entries: ImportedAsset[]) => {
      // The game waits for assets it started with and couldn't load: only starting over gets it going
      if (ctx.game.resources.loaded < ctx.game.resources.toLoad) {
        location.reload()
        return
      }
      for (const entry of entries)
        loadImport(ctx, entry).catch(err => ctx.logger?.warn(`Poly Haven: could not load ${entry?.id}: ${(err as Error).message}`))
    })
  },

  editor(ctx) {
    ctx.editor.addPanel({
      id: PACKAGE,
      title: 'Poly Haven',
      location: 'bottom',
      order: 20,
      padded: false,
      mount: container => mountPanel(container, {
        base: devPluginBase(PACKAGE),
        imported: () => imported,
        preview: entry => openPreview(entry, {
          webgpu: ctx.game.renderer.isWebGPU,
          model: e => (ctx.game.resources.items[modelResource(e.id)] as { scene?: Object3D } | undefined)?.scene,
          lod: {
            load: e => loadModelLod(modelResource(e.id)),
            get: e => modelLodSettings(modelResource(e.id)).maxTriangles,
            set: (e, maxTriangles) => setModelLodSettings(modelResource(e.id), { maxTriangles }),
            subscribe: (e, listener) => onModelLodSettings((resource) => {
              if (resource === modelResource(e.id))
                listener()
            }),
          },
          environment: (e) => {
            const item = ctx.game.resources.items[hdriResource(e.id)] as unknown
            return item instanceof Texture
              ? item
              : undefined
          },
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
        }),
        // The scene explorer and properties refresh on this, like for the editor's own drops
        drop: dropHandler(ctx.game, () => ctx.editor.trigger('assetDropped')),
        onImported: entry => loadImport(ctx, entry),
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }),
    })
  },
})
