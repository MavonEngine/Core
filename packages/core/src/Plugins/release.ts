import type { DevPluginHostOptions } from './DevPluginHost.js'
import type { DevPlugin } from './types.js'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { GRAPH_NAME_RE, GRAPHS_DIR } from '../Graph/types.js'
import { SCENE_NAME_RE, SCENES_DIR } from '../Scene/types.js'
import { defaultImport, devPluginContext, pluginFilesDir } from './DevPluginHost.js'
import { enabledPlugins, pluginGraphDirs, resolveInside } from './ProjectConfig.js'

/*
 * What the release build ships of the files plugins brought into the project (`filesDir`, not committed): each
 * plugin's `release()` makes sure the ones the scenes use are there, downloading them again when needed, and names them.
 */

const GRAPH_EXT = '.graph.json'

/** Every string in a JSON value, however deep */
function strings(value: unknown, into: Set<string>) {
  if (typeof value === 'string') {
    into.add(value)
    // Names inside references like `<package>:<name>` or `<package>/<name>`
    for (const part of value.split(/[:/]/))
      into.add(part)
  }
  else if (Array.isArray(value)) {
    value.forEach(item => strings(item, into))
  }
  else if (value && typeof value === 'object') {
    Object.values(value).forEach(item => strings(item, into))
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  catch {
    return undefined
  }
}

function jsonFiles(dir: string, ext: string, nameRe: RegExp): Map<string, string> {
  const files = new Map<string, string>()
  if (!existsSync(dir))
    return files
  for (const file of readdirSync(dir)) {
    const name = file.slice(0, -ext.length)
    if (file.endsWith(ext) && nameRe.test(name))
      files.set(name, join(dir, file))
  }
  return files
}

/**
 * The names the project's scenes use, directly or through the graphs they name: resources (a model, a texture a
 * material graph samples, an environment map), graphs and the like. Read from every string in the scene files and in
 * the graphs they reach, so new kinds of scene objects need nothing here. A string that only looks like a name keeps a
 * resource it names, which is the safe way to be wrong.
 */
export function usedNames(root: string): Set<string> {
  const used = new Set<string>()
  for (const file of jsonFiles(join(root, SCENES_DIR), '.json', SCENE_NAME_RE).values())
    strings(readJson(file), used)

  const graphs = jsonFiles(join(root, GRAPHS_DIR), GRAPH_EXT, GRAPH_NAME_RE)
  for (const plugin of pluginGraphDirs(root)) {
    for (const [name, file] of jsonFiles(plugin.dir, GRAPH_EXT, GRAPH_NAME_RE)) {
      if (!graphs.has(name))
        graphs.set(name, file)
    }
  }
  // Graphs that use subgraphs reach further: until no new graph is named
  const read = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const [name, file] of graphs) {
      if (read.has(name) || !used.has(name))
        continue
      read.add(name)
      strings(readJson(file), used)
      grew = true
    }
  }
  return used
}

/** A file a plugin brought into the project that the release ships, at `plugins/<package>/<path>` */
export interface ReleaseFile {
  package: string
  /** Relative to the plugin's files directory, and to `pluginAssetBase(package)` in the game */
  path: string
  /** Where it is on disk */
  from: string
}

/**
 * Ask the enabled plugins' dev entries which of their files the release needs: `release()` of each one that has it, with
 * `usesResource` saying what the scenes use. Files it names that are missing or outside its files directory are left
 * out with a warning. A plugin whose `release()` fails fails the build: a release without its files would be broken.
 */
export async function pluginReleaseFiles(options: DevPluginHostOptions): Promise<ReleaseFile[]> {
  const { projectRoot, logger } = options
  const { plugins } = enabledPlugins(projectRoot, 'dev')
  const withRelease: { package: string, plugin: DevPlugin }[] = []
  for (const enabled of plugins) {
    const module = await (options.importEntry ?? defaultImport)(enabled.entry)
    const plugin = module.default as DevPlugin | undefined
    if (plugin && typeof plugin === 'object' && typeof plugin.release === 'function')
      withRelease.push({ package: enabled.package, plugin })
  }
  if (!withRelease.length)
    return []

  const used = usedNames(projectRoot)
  const files: ReleaseFile[] = []
  for (const { package: pkg, plugin } of withRelease) {
    const ctx = devPluginContext(options, pkg, plugin)
    let paths: string[]
    try {
      paths = await plugin.release!({
        ...ctx,
        // The getter on ctx reads mavonengine.json anew; a spread copy would freeze it
        get options() {
          return ctx.options
        },
        usesResource: name => used.has(name),
      })
    }
    catch (err) {
      throw new Error(`${pkg}: could not get the files for the release: ${(err as Error).message}`)
    }

    const dir = pluginFilesDir(projectRoot, pkg)
    for (const path of new Set(paths)) {
      const from = resolveInside(dir, path)
      if (!from || !existsSync(from) || !statSync(from).isFile()) {
        logger.warn(`${pkg}: ${path} is not in its files, left out of the release`)
        continue
      }
      files.push({ package: pkg, path, from })
    }
  }
  return files
}
