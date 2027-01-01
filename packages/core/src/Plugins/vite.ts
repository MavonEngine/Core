import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite'
import type { ProjectLocales } from '../I18n/locale.js'
import type { EnabledPlugin } from './ProjectConfig.js'
import type { ReleaseFile } from './release.js'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { graphFilePath, readGraphFile, resolveGraphFile, writeGraphFile } from '../Graph/loadGraphFile.js'
import { GRAPH_NAME_RE, GRAPHS_DIR, isFunctionGraph } from '../Graph/types.js'
import { localeFiles, localesDir, projectLocales } from '../I18n/files.js'
import { DEFAULT_LOCALE, LOCALES_DIR } from '../I18n/locale.js'
import { VEGETATION_NAME_RE } from '../Prefab/Foliage/vegetationGroupData.js'
import { deleteVegetationFile, readVegetationGroups, writeVegetationFile } from '../Prefab/Foliage/vegetationGroupFiles.js'
import { deleteBrushFile, listBrushes, writeBrushFile } from '../Scatter/loadBrushFile.js'
import { BRUSH_NAME_RE } from '../Scatter/scatterBrush.js'
import { sceneFilePath, writeSceneFile } from '../Scene/loadSceneFile.js'
import { SCENE_NAME_RE, SCENES_DIR } from '../Scene/types.js'
import { formatBuildSummary, listFiles, measureFiles } from './buildSummary.js'
import { DevBridgeHub, handleBridgeRequest } from './devBridge.js'
import { DevPluginHost, pluginFilesDir } from './DevPluginHost.js'
import { fromLocalhost, fromThisPage, readBinaryBody, readBody } from './devRequest.js'
import { DEV_CONTROL_TOKEN_ENV, DEV_CONTROL_TOKEN_HEADER, DEV_CONTROL_URL_ENV, invalidPackages, PLUGIN_INSTALL_PATH } from './install.js'
import { assetsDir, CONFIG_FILE, enabledPlugins, findConfigRoot, pluginGraphDirs, pluginInfos, readConfig, recordPrefabUsage, releaseAssets, resolveInside } from './ProjectConfig.js'
import { pluginReleaseFiles } from './release.js'
import { AUTO_LOD_SAVE_PATH, BRUSHES_PATH, GRAPH_SAVE_PATH, GRAPHS_LIST_PATH, pluginAssetBase, PLUGINS_INFO_PATH, PREFAB_USED_PATH, SCENE_SAVE_PATH, VEGETATION_PATH } from './types.js'

export { AUTO_LOD_SAVE_PATH, BRUSHES_PATH, GRAPH_SAVE_PATH, GRAPHS_LIST_PATH, PLUGIN_INSTALL_PATH, PLUGINS_INFO_PATH, PREFAB_USED_PATH, SCENE_SAVE_PATH, VEGETATION_PATH }

export const VIRTUAL_PLUGINS_ID = 'virtual:mavonengine/plugins'
const RESOLVED_VIRTUAL_PLUGINS_ID = `\0${VIRTUAL_PLUGINS_ID}`

/** Injected into every page Vite serves in dev, starts the dev bridge. Never part of a build */
export const VIRTUAL_DEV_BRIDGE_ID = 'virtual:mavonengine/dev-bridge'
const RESOLVED_VIRTUAL_DEV_BRIDGE_ID = `\0${VIRTUAL_DEV_BRIDGE_ID}`

/**
 * `import.meta.hot` only exists in modules Vite transforms, so this module hands it to the bridge in core,
 * which may be pre-bundled. Imported like the game imports core, so both use the same copy.
 */
const DEV_BRIDGE_ENTRY = '@mavonengine/core/Dev/DevBridge'
const DEV_BRIDGE_MODULE = `import { startDevBridge } from '${DEV_BRIDGE_ENTRY}'

if (import.meta.hot)
  startDevBridge(import.meta.hot)
`

const MAX_BODY_BYTES = 4096
const MAX_SCENE_BYTES = 20 * 1024 * 1024
const MAX_AUTO_LOD_BYTES = 512 * 1024 * 1024
const MODEL_RE = /\.(?:glb|gltf)$/i
/** 'MLOD', the first bytes of a `.lod.bin` */
const AUTO_LOD_MAGIC = 0x444F4C4D
const SCENE_URL_RE = new RegExp(`^/${SCENES_DIR}/([\\w-]+)\\.json$`)
const GRAPH_EXT = '.graph.json'
// `/graphs/<name>.graph.json` for the project's, `/graphs/<package>/<name>.graph.json` for a plugin's
const GRAPH_URL_RE = new RegExp(`^/${GRAPHS_DIR}/(?:((?:@[\\w.-]+/)?[\\w.-]+)/)?([\\w-]+)\\.graph\\.json$`)

const LOCALE_URL_RE = new RegExp(`^/${LOCALES_DIR}/([\\w-]+)\\.json$`)

const CONTENT_TYPES: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.hdr': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.typeface.json': 'application/json',
}

export interface MavonEnginePluginsOptions {
  /** Directory with mavonengine.json. Default: the nearest one from the Vite root upwards */
  root?: string

  /**
   * In dev, let tools (`mavonengine mcp`) inspect the open game tabs through GET /__mavonengine/clients.
   * Only localhost, or with `MAVONENGINE_METRICS_TOKEN` as bearer token when that is set. Default true
   */
  devBridge?: boolean
}

/** Where index.html wants the game's name, `appName` in mavonengine.json: `<title>%MAVONENGINE_APP_NAME%</title>` */
export const APP_NAME_PLACEHOLDER = '%MAVONENGINE_APP_NAME%'

/** What the placeholder becomes without an `appName` */
export const DEFAULT_APP_NAME = 'MavonEngine'

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;',
}
const HTML_SPECIAL_RE = /[&<>"']/g

/** `html` with every placeholder of the game's name filled in, escaped */
export function fillAppName(html: string, appName: string | undefined): string {
  if (!html.includes(APP_NAME_PLACEHOLDER))
    return html
  const name = (appName?.trim() || DEFAULT_APP_NAME).replace(HTML_SPECIAL_RE, char => HTML_ESCAPES[char])
  return html.split(APP_NAME_PLACEHOLDER).join(name)
}

/**
 * Vite plugin for MavonEngine engine plugins:
 * - fills in the game's name, `appName` in mavonengine.json, where index.html has `%MAVONENGINE_APP_NAME%`, in dev
 *   and in the build
 * - `virtual:mavonengine/plugins` exports the client entries of the plugins enabled in mavonengine.json
 * - serves the project's translations, `locales/<locale>.json`, at `/locales/`, ships them in the build, and tells the
 *   game through `virtual:mavonengine/plugins` which there are
 * - in dev, serves plugin assets under `/plugins/<package>/` and records the prefabs the editor places
 * - in dev, lists the project's plugins with their version and readme for the editor's Plugins view
 * - in dev, under `mavonengine dev`, lets the editor install packages: the request is handed to that process
 * - on build, copies only the plugin assets the release needs into `plugins/<package>/`, with the files plugins brought
 *   into the project (their `filesDir`) that the scenes use, which their dev entries' `release()` fetch again if needed
 * - on build, lists the sizes of the files from `public/`, which Vite's summary leaves out, and the total
 * - in dev, the dev bridge: tools can inspect the open game tabs (renderer, world, logs, screenshots)
 * - in dev, runs the plugins' dev entries and routes `/__mavonengine/plugins/<package>/` to them
 */
export function mavonEnginePlugins(options: MavonEnginePluginsOptions = {}): Plugin {
  let config: ResolvedConfig
  /** What the virtual module was last generated from, to regenerate it only when that changes */
  let loadedSignature: string | undefined
  /** The same without the options of plugins that turned off `reloadOnOptions`, to reload only when that changes */
  let loadedReloadSignature: string | undefined
  /** The dev server, to watch the entries of the plugins it loads */
  let devServer: ViteDevServer | undefined
  /** In dev, the plugin client entries the module imports, by file: rebuilding one reloads the page */
  const watchedEntries = new Map<string, string>()

  const projectRoot = () => options.root ?? findConfigRoot(config.root)

  /** The project's locale files and default locale, as the game is told */
  const locales = (root: string): ProjectLocales => {
    let defaultLocale: unknown
    try {
      defaultLocale = readConfig(root).defaultLocale
    }
    catch {
      // An unreadable mavonengine.json is reported where the plugins are read from it
    }
    return projectLocales(root, defaultLocale)
  }

  const clientPlugins = (root: string) => {
    const result = enabledPlugins(root, 'client')
    const projectLocales = locales(root)
    return {
      ...result,
      locales: projectLocales,
      signature: JSON.stringify([
        result.plugins.map(p => [p.package, p.entry, p.options]),
        projectLocales,
      ]),
      reloadSignature: JSON.stringify([
        result.plugins.map(p => [
          p.package,
          p.entry,
          p.manifest.reloadOnOptions === false
            ? null
            : p.options,
        ]),
        projectLocales,
      ]),
    }
  }

  const warn = (message: string) => config.logger.warn(`[mavonengine] ${message}`)

  /** In a build: the files plugins brought into the project that the release ships */
  let releaseFiles: ReleaseFile[] = []

  const devBridge = options.devBridge ?? true
  let bridge: DevBridgeHub | undefined
  let devPlugins: DevPluginHost | undefined
  let devPluginsRoot: string | undefined
  /** The dev server's socket to the open pages, for the dev entries' `ctx.notify()` */
  let sendToPages: ((event: string, data: unknown) => void) | undefined

  /** Start, restart or stop the plugins' dev entries for the project root as it is now */
  const syncDevPlugins = () => {
    const root = projectRoot()
    if (root !== devPluginsRoot) {
      void devPlugins?.close()
      devPluginsRoot = root
      devPlugins = root
        ? new DevPluginHost({
            projectRoot: root,
            // Vite's paths use / on Windows too: native ones, like projectRoot and dataDir, so plugins can compare them
            clientRoot: resolve(config.root),
            publicDir: resolve(config.publicDir || join(config.root, 'public')),
            logger: {
              info: message => config.logger.info(`[mavonengine] ${message}`),
              warn,
              error: message => config.logger.error(`[mavonengine] ${message}`),
            },
            send: (event, data) => sendToPages?.(event, data),
          })
        : undefined
    }
    return devPlugins?.sync()
  }

  return {
    name: 'mavonengine-plugins',

    configResolved(resolved) {
      config = resolved
    },

    resolveId(id) {
      if (id === VIRTUAL_PLUGINS_ID)
        return RESOLVED_VIRTUAL_PLUGINS_ID
      if (id === VIRTUAL_DEV_BRIDGE_ID && devBridge && config.command === 'serve')
        return RESOLVED_VIRTUAL_DEV_BRIDGE_ID
      return undefined
    },

    async load(id) {
      if (id === RESOLVED_VIRTUAL_DEV_BRIDGE_ID) {
        // Without core where the game imports it from there is no game to inspect
        if (!await this.resolve(DEV_BRIDGE_ENTRY, join(config.root, 'index.html'))) {
          warn(`Dev bridge off: ${DEV_BRIDGE_ENTRY} can't be resolved from ${config.root}`)
          return 'export {}\n'
        }
        return DEV_BRIDGE_MODULE
      }

      if (id !== RESOLVED_VIRTUAL_PLUGINS_ID)
        return undefined

      const root = projectRoot()
      if (!root) {
        loadedSignature = loadedReloadSignature = JSON.stringify([])
        return 'export default []\n'
      }

      // For `vite build --watch`. In dev `watchConfig` handles changes: as a watch file of this module, every change
      // would make Vite reload the page itself, even ones that shouldn't, like recorded prefabs
      if (config.command === 'build')
        this.addWatchFile(join(root, CONFIG_FILE))

      const { plugins, warnings, incompatible, signature, reloadSignature, locales: projectLocales } = clientPlugins(root)
      loadedSignature = signature
      loadedReloadSignature = reloadSignature
      warnings.forEach(warning => warn(`Plugin skipped: ${warning}`))
      incompatible.forEach(warning => warn(`Plugin loaded anyway: ${warning}`))

      // In a release, tell the game which plugin assets exist so it doesn't request the ones left out
      const shipped = config.command === 'build'
        ? shippedAssetsByPackage(root, releaseFiles)
        : undefined

      if (config.command !== 'serve')
        return generatePluginsModule(plugins, shipped, undefined, projectLocales)

      watchEntries(plugins)
      return generatePluginsModule(plugins, shipped, entryVersions(plugins), projectLocales)
    },

    transformIndexHtml: {
      // Before Vite's own %…% replacement, so it never sees the placeholder
      order: 'pre',
      handler(html) {
        // Read for every page in dev, so a changed name shows on the next reload; once in a build
        let appName: string | undefined
        const root = projectRoot()
        if (root) {
          try {
            const configured = readConfig(root).appName
            appName = typeof configured === 'string'
              ? configured
              : undefined
          }
          catch (err) {
            warn(`Could not read the game's name: ${(err as Error).message}`)
          }
        }

        const tags = devBridge && config.command === 'serve'
          // First in <head> so it also catches errors thrown while the game starts
          ? [
              {
                tag: 'script',
                attrs: { type: 'module', src: `${config.base}@id/__x00__${VIRTUAL_DEV_BRIDGE_ID}` },
                injectTo: 'head-prepend' as const,
              },
            ]
          : []
        return {
          html: fillAppName(html, appName),
          tags,
        }
      },
    },

    async configureServer(server) {
      devServer = server
      sendToPages = (event, data) => server.ws.send(event, data)
      watchConfig(server)
      watchLocales(server)
      server.watcher.on('change', onEntryChange)
      server.watcher.on('add', onEntryChange)
      if (devBridge)
        bridge = new DevBridgeHub(server.ws)
      await syncDevPlugins()

      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]

        if (devPlugins?.handle(req, res))
          return

        if (bridge && handleBridgeRequest(bridge, req, res))
          return

        // Lets the dev bridge's `trace` sample JS stacks with the JS Self-Profiling API (Chromium). Only matters on pages
        if (bridge)
          res.setHeader('Document-Policy', 'js-profiling')

        if (req.method === 'POST' && url === PREFAB_USED_PATH) {
          handlePrefabUsed(req, res)
          return
        }

        if ((req.method === 'GET' || req.method === 'POST') && url === PLUGIN_INSTALL_PATH) {
          void handlePluginInstall(req, res)
          return
        }

        if (req.method === 'GET' && url === PLUGINS_INFO_PATH) {
          handlePluginsInfo(req, res)
          return
        }

        if (req.method === 'POST' && url === SCENE_SAVE_PATH) {
          handleSceneSave(req, res)
          return
        }

        if ((req.method === 'GET' || req.method === 'HEAD') && SCENE_URL_RE.test(url) && serveScene(url, req, res))
          return

        if (req.method === 'POST' && url === AUTO_LOD_SAVE_PATH) {
          handleAutoLodSave(req, res)
          return
        }

        if (req.method === 'POST' && url === GRAPH_SAVE_PATH) {
          handleGraphSave(req, res)
          return
        }

        if ((req.method === 'GET' || req.method === 'POST') && url === BRUSHES_PATH) {
          handleBrushes(req, res)
          return
        }

        if ((req.method === 'GET' || req.method === 'POST') && url === VEGETATION_PATH) {
          handleVegetation(req, res)
          return
        }

        if (req.method === 'GET' && url === GRAPHS_LIST_PATH) {
          handleGraphList(res)
          return
        }

        if ((req.method === 'GET' || req.method === 'HEAD') && GRAPH_URL_RE.test(url) && serveGraph(url, req, res))
          return

        if ((req.method === 'GET' || req.method === 'HEAD') && LOCALE_URL_RE.test(url) && serveLocale(url, req, res))
          return

        if ((req.method === 'GET' || req.method === 'HEAD') && url.startsWith('/plugins/') && servePluginAsset(url, req, res))
          return

        next()
      })
    },

    async buildStart() {
      releaseFiles = []
      const root = projectRoot()
      if (config.command !== 'build' || config.build.ssr || !root)
        return
      releaseFiles = await pluginReleaseFiles({
        projectRoot: root,
        clientRoot: resolve(config.root),
        publicDir: resolve(config.publicDir || join(config.root, 'public')),
        logger: {
          info: message => config.logger.info(`[mavonengine] ${message}`),
          warn,
          error: message => config.logger.error(`[mavonengine] ${message}`),
        },
      })
    },

    async closeBundle() {
      // Also called when the dev server closes
      const closing = devPlugins
      devPlugins = devPluginsRoot = undefined
      await closing?.close()
    },

    generateBundle() {
      if (config.command !== 'build' || config.build.ssr)
        return

      const scenes = scenesDir()
      if (existsSync(scenes)) {
        const files = readdirSync(scenes).filter(file => file.endsWith('.json') && SCENE_NAME_RE.test(file.slice(0, -'.json'.length)))
        for (const file of files) {
          this.emitFile({
            type: 'asset',
            fileName: `${SCENES_DIR}/${file}`,
            source: readFileSync(join(scenes, file)),
          })
        }
        if (files.length) {
          config.logger.info(`[mavonengine] Shipping ${files.length} scene${files.length === 1
            ? ''
            : 's'}`)
        }
      }

      // The project's graphs, and the plugins' under graphs/<package>/
      const shipped = [
        {
          dir: graphsDir(),
          to: GRAPHS_DIR,
          files: graphFiles(),
        },
        ...pluginGraphs().map(plugin => ({ dir: plugin.dir, to: `${GRAPHS_DIR}/${plugin.package}`, files: plugin.files })),
      ]
      let graphCount = 0
      for (const { dir, to, files } of shipped) {
        for (const file of files) {
          this.emitFile({
            type: 'asset',
            fileName: `${to}/${file}`,
            source: readFileSync(join(dir, file)),
          })
          graphCount++
        }
      }
      if (graphCount) {
        config.logger.info(`[mavonengine] Shipping ${graphCount} graph${graphCount === 1
          ? ''
          : 's'}`)
      }

      const root = projectRoot()
      if (!root)
        return

      const translations = localeFiles(root)
      for (const file of translations) {
        this.emitFile({
          type: 'asset',
          fileName: `${LOCALES_DIR}/${file.file}`,
          source: readFileSync(file.path),
        })
      }
      if (translations.length)
        config.logger.info(`[mavonengine] Shipping translations: ${translations.map(file => file.locale).join(', ')}`)

      const { assets, warnings } = releaseAssets(root)
      warnings.forEach(warning => this.warn(warning))

      for (const asset of assets) {
        this.emitFile({
          type: 'asset',
          fileName: asset.to,
          source: readFileSync(asset.from),
        })
      }

      if (assets.length) {
        config.logger.info(`[mavonengine] Shipping ${assets.length} plugin asset${assets.length === 1
          ? ''
          : 's'}`)
      }

      for (const file of releaseFiles) {
        this.emitFile({
          type: 'asset',
          fileName: `plugins/${file.package}/${file.path}`,
          source: readFileSync(file.from),
        })
      }
      if (releaseFiles.length) {
        config.logger.info(`[mavonengine] Shipping ${releaseFiles.length} file${releaseFiles.length === 1
          ? ''
          : 's'} plugins imported, those the scenes use`)
      }
    },

    writeBundle: {
      // Below Vite's own summary
      order: 'post',
      sequential: true,
      async handler(output, bundle) {
        if (config.command !== 'build' || config.build.ssr || config.build.lib)
          return

        const outDir = output.dir ?? resolve(config.root, config.build.outDir)
        const compressed = config.build.reportCompressedSize
        const bundled = Object.keys(bundle)
        const inBundle = new Set(bundled)
        const publicFiles = config.publicDir && config.build.copyPublicDir && existsSync(config.publicDir)
          ? listFiles(config.publicDir).filter(file => !inBundle.has(file))
          : []

        config.logger.info(formatBuildSummary(
          await measureFiles(config.publicDir, publicFiles, compressed),
          await measureFiles(outDir, bundled, compressed),
          relative(config.root, outDir).split('\\').join('/'),
          compressed,
        ))
      },
    },
  }

  /**
   * Reload the page when the plugin set or options change, and restart the dev entries when the plugin set changes.
   * Changes to `prefabs`, which the editor writes while you work, don't reload since they only matter for the release,
   * nor do changes to the options of a plugin that turned off `reloadOnOptions`.
   */
  function watchConfig(server: ViteDevServer) {
    const candidates = new Set<string>()
    const root = projectRoot()
    if (root) {
      candidates.add(join(root, CONFIG_FILE))
    }
    else {
      // Not created yet: `mavonengine install` puts it in the project root, usually here or one level up
      candidates.add(join(config.root, CONFIG_FILE))
      candidates.add(join(dirname(config.root), CONFIG_FILE))
    }

    server.watcher.add([...candidates])

    const onChange = (file: string) => {
      if (!candidates.has(resolve(file)))
        return

      void syncDevPlugins()

      const current = projectRoot()
      let signature = JSON.stringify([])
      let reloadSignature = signature
      try {
        if (current)
          ({ signature, reloadSignature } = clientPlugins(current))
      }
      catch (err) {
        warn((err as Error).message)
        return
      }

      if (loadedSignature === undefined || signature === loadedSignature)
        return

      // Regenerated on the next request, so a reload later gets the current options even without one now
      const module = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_PLUGINS_ID)
      if (module)
        server.moduleGraph.invalidateModule(module)

      if (reloadSignature === loadedReloadSignature)
        return

      config.logger.info(`[mavonengine] ${CONFIG_FILE} plugins changed, reloading`)
      server.ws.send({ type: 'full-reload' })
    }

    server.watcher.on('change', onChange)
    server.watcher.on('add', onChange)
    server.watcher.on('unlink', onChange)
  }

  /**
   * Reload the page when a translations file of the project is written, added or removed: the game loads them when it
   * starts, and is told which there are through the virtual module
   */
  function watchLocales(server: ViteDevServer) {
    const root = projectRoot()
    if (!root)
      return
    const dir = localesDir(root)
    server.watcher.add(dir)

    const onChange = (file: string) => {
      if (dirname(resolve(file)) !== dir || !file.endsWith('.json'))
        return
      const module = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_PLUGINS_ID)
      if (module)
        server.moduleGraph.invalidateModule(module)
      config.logger.info(`[mavonengine] Translations changed, reloading`)
      server.ws.send({ type: 'full-reload' })
    }

    server.watcher.on('change', onChange)
    server.watcher.on('add', onChange)
    server.watcher.on('unlink', onChange)
  }

  /**
   * Watch the plugins' client entries in dev. Vite serves a plugin installed through node_modules (a linked one, or one
   * from `file:`) as a dependency, cached by the browser for a year, and doesn't watch it
   */
  function watchEntries(plugins: Pick<EnabledPlugin, 'package' | 'entry'>[]) {
    watchedEntries.clear()
    for (const plugin of plugins)
      watchedEntries.set(resolve(plugin.entry), plugin.package)
    devServer?.watcher.add([
      ...watchedEntries.keys(),
    ])
  }

  /** A rebuilt plugin: regenerate the module, so it imports the new build under a new URL, and reload the page */
  function onEntryChange(file: string) {
    const pkg = watchedEntries.get(resolve(file))
    if (!pkg || !devServer)
      return
    const module = devServer.moduleGraph.getModuleById(RESOLVED_VIRTUAL_PLUGINS_ID)
    if (module)
      devServer.moduleGraph.invalidateModule(module)
    config.logger.info(`[mavonengine] ${pkg} was rebuilt, reloading`)
    devServer.ws.send({ type: 'full-reload' })
  }

  /**
   * A plugin's file at `path` (`/plugins/<package>/...`): what the plugin ships, then what it brought into the project.
   * With the plugin's package and where the project keeps its files
   */
  function pluginAsset(path: string): { file?: string, filesDir: string, relative: string } | undefined {
    const root = projectRoot()
    if (!root)
      return undefined

    let plugins: EnabledPlugin[]
    try {
      plugins = enabledPlugins(root, 'client').plugins
    }
    catch {
      return undefined
    }

    for (const plugin of plugins) {
      const base = pluginAssetBase(plugin.package)
      if (!path.startsWith(base))
        continue

      const relative = path.slice(base.length)
      const filesDir = pluginFilesDir(root, plugin.package)
      const file = [
        assetsDir(plugin),
        filesDir,
      ]
        .map(dir => resolveInside(dir, relative))
        .find(candidate => candidate && existsSync(candidate) && statSync(candidate).isFile())
      return { file, filesDir, relative }
    }
    return undefined
  }

  function servePluginAsset(url: string, req: IncomingMessage, res: ServerResponse): boolean {
    let path: string
    try {
      path = decodeURIComponent(url)
    }
    catch {
      return false
    }

    const file = pluginAsset(path)?.file
    if (!file)
      return false

    res.statusCode = 200
    res.setHeader('Content-Type', contentType(file))
    res.setHeader('Content-Length', statSync(file).size)
    res.setHeader('Cache-Control', 'no-cache')
    if (req.method === 'HEAD')
      res.end()
    else
      createReadStream(file).pipe(res)
    return true
  }

  /** `<project root>/scenes`, the Vite root when there is no mavonengine.json */
  function scenesDir() {
    return join(projectRoot() ?? config.root, SCENES_DIR)
  }

  /** Scenes are read from disk on every request so the game always gets what the editor saved last */
  function serveScene(url: string, req: IncomingMessage, res: ServerResponse): boolean {
    const name = SCENE_URL_RE.exec(url)![1]
    const file = sceneFilePath(dirname(scenesDir()), name)
    if (!existsSync(file))
      return false

    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Length', statSync(file).size)
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'HEAD')
      res.end()
    else
      createReadStream(file).pipe(res)
    return true
  }

  /**
   * A translations file of the project, read from disk on every request. A locale the project has no file for is
   * answered with 404 rather than left to the page fallback, which would send the game HTML. Left alone when the
   * project has no `locales/`, e.g. for a game that serves translations of its own there
   */
  function serveLocale(url: string, req: IncomingMessage, res: ServerResponse): boolean {
    const root = projectRoot()
    if (!root || !existsSync(localesDir(root)))
      return false

    const name = LOCALE_URL_RE.exec(url)![1]
    const file = localeFiles(root).find(candidate => candidate.locale === name)
    if (!file) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: `No translations for ${name}` }))
      return true
    }

    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Length', statSync(file.path).size)
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'HEAD')
      res.end()
    else
      createReadStream(file.path).pipe(res)
    return true
  }

  /** `<project root>/graphs`, the Vite root when there is no mavonengine.json */
  function graphsDir() {
    return join(projectRoot() ?? config.root, GRAPHS_DIR)
  }

  /** The graph files' names in `dir` (graphs/ by default), e.g. `lava.graph.json` */
  function graphFiles(dir = graphsDir()): string[] {
    if (!existsSync(dir))
      return []
    return readdirSync(dir)
      .filter(file => file.endsWith(GRAPH_EXT) && GRAPH_NAME_RE.test(file.slice(0, -GRAPH_EXT.length)))
      .sort()
  }

  /** The graphs the enabled plugins ship in their graphs/ */
  function pluginGraphs(): { package: string, dir: string, files: string[] }[] {
    const root = projectRoot()
    return root
      ? pluginGraphDirs(root).map(plugin => ({
          ...plugin,
          files: graphFiles(plugin.dir),
        }))
      : []
  }

  /** Read from disk on every request, like scenes, so the game gets what the editor saved last */
  function serveGraph(url: string, req: IncomingMessage, res: ServerResponse): boolean {
    const [, plugin, name] = GRAPH_URL_RE.exec(url)!
    let file: string
    try {
      file = resolveGraphFile(dirname(graphsDir()), plugin
        ? `${plugin}:${name}`
        : name!)
    }
    catch {
      return false
    }
    if (!existsSync(file))
      return false

    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Length', statSync(file).size)
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'HEAD')
      res.end()
    else
      createReadStream(file).pipe(res)
    return true
  }

  function handleGraphList(res: ServerResponse) {
    const listing = (dir: string, file: string, plugin?: string) => {
      try {
        const graph = readGraphFile(join(dir, file))
        const name = file.slice(0, -GRAPH_EXT.length)
        // A function graph is used as a node in others
        const fn = isFunctionGraph(graph)
          ? { function: true }
          : {}
        return [
          plugin
            ? {
                name: `${plugin}:${name}`,
                kind: graph.kind,
                plugin,
                ...fn,
              }
            : { name, kind: graph.kind, ...fn },
        ]
      }
      catch (err) {
        config.logger.warn(`[mavonengine] Skipping graph ${plugin
          ? `${plugin}:`
          : ''}${file}: ${(err as Error).message}`)
        return []
      }
    }
    const graphs = [
      ...graphFiles().flatMap(file => listing(graphsDir(), file)),
      ...pluginGraphs().flatMap(plugin => plugin.files.flatMap(file => listing(plugin.dir, file, plugin.package))),
    ]
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify({ graphs }))
  }

  function handleGraphSave(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    readBody(req, MAX_SCENE_BYTES).then((body) => {
      let name: unknown
      let graph: unknown
      try {
        ({ name, graph } = JSON.parse(body) as Record<string, unknown>)
      }
      catch {
        reply(400, { error: 'Expected a JSON body' })
        return
      }

      if (typeof name !== 'string' || !GRAPH_NAME_RE.test(name)) {
        reply(400, { error: 'Expected { name, graph } with a name of letters, digits, - and _' })
        return
      }

      try {
        const file = graphFilePath(dirname(graphsDir()), name)
        const written = writeGraphFile(file, graph)
        config.logger.info(`[mavonengine] Saved graph ${name} (${written.nodes.length} nodes) to ${file}`)
        reply(200, { saved: true, file, graph: written })
      }
      catch (err) {
        reply(400, { error: (err as Error).message })
      }
    }, (err: Error) => reply(413, { error: err.message }))
  }

  /** GET: every brush of the project and the enabled plugins. POST { name, brush }: save one, POST { name, delete: true }: remove one */
  function handleBrushes(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(body))
    }
    const root = projectRoot() ?? config.root

    if (req.method === 'GET') {
      reply(200, {
        brushes: listBrushes(root, (file, err) => config.logger.warn(`[mavonengine] Skipping brush ${file}: ${err.message}`)),
      })
      return
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    readBody(req, MAX_SCENE_BYTES).then((body) => {
      let request: { name?: unknown, brush?: unknown, delete?: unknown }
      try {
        request = JSON.parse(body) as typeof request
      }
      catch {
        reply(400, { error: 'Expected a JSON body' })
        return
      }

      const { name } = request
      if (typeof name !== 'string' || !BRUSH_NAME_RE.test(name)) {
        reply(400, { error: 'Expected { name, brush } with a name of letters, digits, - and _' })
        return
      }

      try {
        if (request.delete === true) {
          deleteBrushFile(root, name)
          config.logger.info(`[mavonengine] Deleted brush ${name}`)
          reply(200, { deleted: true })
          return
        }
        const brush = writeBrushFile(root, name, request.brush)
        config.logger.info(`[mavonengine] Saved brush ${name} (${brush.entries.length} assets)`)
        reply(200, { saved: true, brush })
      }
      catch (err) {
        reply(400, { error: (err as Error).message })
      }
    }, (err: Error) => reply(413, { error: err.message }))
  }

  function handleVegetation(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(body))
    }
    const root = projectRoot() ?? config.root

    if (req.method === 'GET') {
      reply(200, {
        groups: readVegetationGroups(root, (file, err) => config.logger.warn(`[mavonengine] Skipping vegetation group ${file}: ${err.message}`)),
      })
      return
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    readBody(req, MAX_SCENE_BYTES).then((body) => {
      let request: { name?: unknown, group?: unknown, delete?: unknown }
      try {
        request = JSON.parse(body) as typeof request
      }
      catch {
        reply(400, { error: 'Expected a JSON body' })
        return
      }

      const { name } = request
      if (typeof name !== 'string' || !VEGETATION_NAME_RE.test(name)) {
        reply(400, { error: 'Expected { name, group } with a name of letters, digits, - and _' })
        return
      }

      try {
        if (request.delete === true) {
          deleteVegetationFile(root, name)
          config.logger.info(`[mavonengine] Deleted vegetation group ${name}`)
          reply(200, { deleted: true })
          return
        }
        const group = writeVegetationFile(root, name, request.group)
        config.logger.info(`[mavonengine] Saved vegetation group ${name} (${group.entries.length} models)`)
        reply(200, { saved: true, group })
      }
      catch (err) {
        reply(400, { error: (err as Error).message })
      }
    }, (err: Error) => reply(413, { error: err.message }))
  }

  /** POST ?model=<path>: saves the body, a model's Auto LOD clusters, as `<model>.lod.bin` next to it in the public directory */
  function handleAutoLodSave(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    const params = new URL(req.url ?? '', 'http://localhost').searchParams
    const model = params.get('model') ?? ''
    // ?settings: the model's Auto LOD settings (`.lod.json`), else its clusters (`.lod.bin`)
    const settings = params.has('settings')
    const suffix = settings
      ? '.lod.json'
      : '.lod.bin'
    // The model's path as the game loads it: from the page, maybe under the base
    let path = new URL(model, `http://localhost${config.base}`).pathname
    if (path.startsWith(config.base))
      path = path.slice(config.base.length)
    path = `/${decodeURIComponent(path).replace(/^\/+/, '')}`

    let target: string | undefined
    if (MODEL_RE.test(path)) {
      const plugin = pluginAsset(path)
      if (plugin) {
        // Next to a model a plugin brought in. One the plugin ships gets its clusters in the project's files of the
        // plugin, which are served at the same path
        target = plugin.file && resolveInside(plugin.filesDir, `${plugin.relative}${suffix}`)
      }
      else {
        const file = resolveInside(resolve(config.publicDir || join(config.root, 'public')), path.slice(1))
        target = file && existsSync(file)
          ? `${file}${suffix}`
          : undefined
      }
    }
    if (!target) {
      reply(400, { error: `Expected ?model= a .glb or .gltf in the public directory or of a plugin, got "${model}"` })
      return
    }

    if (settings) {
      readBody(req, MAX_BODY_BYTES).then((body) => {
        let maxTriangles: unknown
        try {
          ({ maxTriangles } = JSON.parse(body) as Record<string, unknown>)
        }
        catch {
          reply(400, { error: 'Expected a JSON body' })
          return
        }
        if (typeof maxTriangles !== 'number' || !Number.isFinite(maxTriangles) || maxTriangles < 0) {
          reply(400, { error: 'Expected { maxTriangles } of 0 or more' })
          return
        }
        try {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, `${JSON.stringify({
            maxTriangles: Math.round(maxTriangles),
          }, null, 2)}\n`)
          config.logger.info(`[mavonengine] Saved Auto LOD settings of ${path}`)
          reply(200, { saved: true, file: target })
        }
        catch (err) {
          reply(500, { error: (err as Error).message })
        }
      }, (err: Error) => reply(413, { error: err.message }))
      return
    }

    readBinaryBody(req, MAX_AUTO_LOD_BYTES).then((body) => {
      if (body.length < 12 || body.length % 4 !== 0 || body.readUInt32LE(0) !== AUTO_LOD_MAGIC) {
        reply(400, { error: 'Expected the bytes of a .lod.bin' })
        return
      }
      try {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, body)
        config.logger.info(`[mavonengine] Saved Auto LOD clusters of ${path} (${Math.round(body.length / 1024)} KB)`)
        reply(200, { saved: true, file: target })
      }
      catch (err) {
        reply(500, { error: (err as Error).message })
      }
    }, (err: Error) => reply(413, { error: err.message }))
  }

  function handleSceneSave(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    readBody(req, MAX_SCENE_BYTES).then((body) => {
      let name: unknown
      let scene: unknown
      try {
        ({ name, scene } = JSON.parse(body) as Record<string, unknown>)
      }
      catch {
        reply(400, { error: 'Expected a JSON body' })
        return
      }

      if (typeof name !== 'string' || !SCENE_NAME_RE.test(name)) {
        reply(400, { error: 'Expected { name, scene } with a name of letters, digits, - and _' })
        return
      }

      try {
        const file = sceneFilePath(dirname(scenesDir()), name)
        const written = writeSceneFile(file, scene)
        config.logger.info(`[mavonengine] Saved scene ${name} (${written.objects.length} objects) to ${file}`)
        reply(200, { saved: true, file, scene: written })
      }
      catch (err) {
        reply(400, { error: (err as Error).message })
      }
    }, (err: Error) => reply(413, { error: err.message }))
  }

  /**
   * GET: whether packages can be installed from the editor, and the running or last install.
   * POST { packages }: start installing them. The work is done by the `mavonengine dev` process that started this
   * dev server, which also restarts it afterwards, so the answer only says that the install started.
   *
   * Installing a package runs its code, so this takes requests from localhost and from this page only:
   * another site open in the browser can't use it.
   */
  async function handlePluginInstall(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(body))
    }

    if (!fromLocalhost(req)) {
      reply(403, { error: 'Only available from localhost' })
      return
    }

    const controlUrl = process.env[DEV_CONTROL_URL_ENV]
    const headers = { [DEV_CONTROL_TOKEN_HEADER]: process.env[DEV_CONTROL_TOKEN_ENV] ?? '' }
    const unavailable = 'Start the project with `mavonengine dev` to install packages from here'

    if (req.method === 'GET') {
      if (!controlUrl) {
        reply(200, { available: false, reason: unavailable, job: null })
        return
      }

      try {
        const status = await fetch(`${controlUrl}/status`, { headers })
        if (!status.ok)
          throw new Error(`it answered ${status.status}`)
        reply(200, {
          available: true,
          ...await status.json() as object,
        })
      }
      catch (err) {
        reply(200, { available: false, reason: `mavonengine dev can't be reached: ${(err as Error).message}`, job: null })
      }
      return
    }

    if (!fromThisPage(req)) {
      reply(403, { error: 'Only the page this dev server serves may install packages' })
      return
    }
    // A JSON body can't be sent across origins without the browser asking first
    if (!req.headers['content-type']?.includes('application/json')) {
      reply(415, { error: 'Expected a JSON body' })
      return
    }

    let packages: unknown
    try {
      ({ packages } = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as Record<string, unknown>)
    }
    catch {
      reply(400, { error: 'Expected a JSON body' })
      return
    }

    const invalid = invalidPackages(packages)
    if (invalid) {
      reply(400, { error: invalid })
      return
    }

    if (!controlUrl) {
      reply(409, { error: unavailable })
      return
    }

    try {
      const started = await fetch(`${controlUrl}/install`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ packages }),
      })
      reply(started.status, await started.json() as object)
    }
    catch (err) {
      reply(502, { error: `mavonengine dev can't be reached: ${(err as Error).message}` })
    }
  }

  /** Read from disk on every request, so a plugin that was just installed or updated shows without a restart */
  function handlePluginsInfo(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: object) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(body))
    }

    if (!fromLocalhost(req)) {
      reply(403, { error: 'Only available from localhost' })
      return
    }

    const root = projectRoot()
    if (!root) {
      reply(200, { root: null, plugins: [] })
      return
    }

    try {
      reply(200, {
        root,
        plugins: pluginInfos(root),
      })
    }
    catch (err) {
      reply(500, { error: (err as Error).message })
    }
  }

  function handlePrefabUsed(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body?: object) => {
      res.statusCode = status
      if (body) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      }
      else {
        res.end()
      }
    }

    if (!fromLocalhost(req) || !fromThisPage(req)) {
      reply(403, { error: 'Only available from this dev server\'s pages' })
      return
    }

    const root = projectRoot()
    if (!root) {
      reply(404, { error: `No ${CONFIG_FILE} found` })
      return
    }

    let body = ''
    let tooLarge = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
      if (body.length > MAX_BODY_BYTES) {
        tooLarge = true
        req.destroy()
      }
    })
    req.on('end', () => {
      if (tooLarge)
        return

      let plugin: unknown
      let prefab: unknown
      try {
        ({ plugin, prefab } = JSON.parse(body) as Record<string, unknown>)
      }
      catch {
        reply(400, { error: 'Expected a JSON body' })
        return
      }

      if (typeof plugin !== 'string' || typeof prefab !== 'string' || !plugin || !prefab) {
        reply(400, { error: 'Expected { plugin: string, prefab: string }' })
        return
      }

      try {
        const recorded = recordPrefabUsage(root, plugin, prefab)
        if (recorded)
          config.logger.info(`[mavonengine] ${plugin}: prefab ${prefab} is now used, its assets will ship in the release`)
        reply(200, { recorded })
      }
      catch (err) {
        reply(500, { error: (err as Error).message })
      }
    })
  }
}

function shippedAssetsByPackage(root: string, files: ReleaseFile[] = []): Map<string, string[]> {
  const shipped = new Map<string, string[]>()
  for (const asset of [
    ...releaseAssets(root).assets,
    ...files,
  ]) {
    if (!shipped.has(asset.package))
      shipped.set(asset.package, [])
    shipped.get(asset.package)!.push(asset.path)
  }
  return shipped
}

/**
 * When each plugin entry was last written, for the dev server to import it under a URL that changes with every build.
 * An entry that can't be read gets none: the import fails on its own, with a clearer error
 */
export function entryVersions(plugins: Pick<EnabledPlugin, 'entry'>[]): Map<string, number> {
  const versions = new Map<string, number>()
  for (const plugin of plugins) {
    try {
      versions.set(plugin.entry, Math.floor(statSync(plugin.entry).mtimeMs))
    }
    catch {}
  }
  return versions
}

/**
 * Source of `virtual:mavonengine/plugins`. With `versions` (dev), each import carries its entry's version, so a rebuilt
 * plugin isn't taken from the browser's cache
 */
export function generatePluginsModule(plugins: Pick<EnabledPlugin, 'package' | 'entry' | 'options'>[], shipped?: Map<string, string[]>, versions?: Map<string, number>, locales?: ProjectLocales): string {
  const imports = plugins.map((plugin, i) => {
    const version = versions?.get(plugin.entry)
    const url = `${plugin.entry.split('\\').join('/')}${version === undefined
      ? ''
      : `?mtime=${version}`}`
    return `import plugin${i} from ${JSON.stringify(url)}`
  })

  const entries = plugins.map((plugin, i) => {
    const fields = [
      `package: ${JSON.stringify(plugin.package)}`,
      `options: ${JSON.stringify(plugin.options)}`,
      `plugin: plugin${i}`,
    ]
    if (shipped)
      fields.push(`shippedAssets: ${JSON.stringify(shipped.get(plugin.package) ?? [])}`)
    return `  { ${fields.join(', ')} },`
  })

  // Only said when the project has translations: `Game.usePlugins()` reads it off the list
  if (locales && (locales.available.length || locales.default !== DEFAULT_LOCALE)) {
    return [
      ...imports,
      '',
      'const plugins = [',
      ...entries,
      ']',
      `plugins.locales = ${JSON.stringify(locales)}`,
      '',
      'export default plugins',
      '',
    ].join('\n')
  }

  return [
    ...imports,
    '',
    'export default [',
    ...entries,
    ']',
    '',
  ].join('\n')
}

function contentType(file: string): string {
  const lower = file.toLowerCase()
  if (lower.endsWith('.typeface.json'))
    return CONTENT_TYPES['.typeface.json']
  return CONTENT_TYPES[extname(lower)] ?? 'application/octet-stream'
}
