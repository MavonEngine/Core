import type { MavonEngineConfig } from '../Plugins/ProjectConfig.js'
import type { PackageJson } from '../Utils/json.js'
import type { ProjectFiles } from './ProjectFiles.js'

/**
 * Changes to a project that a new @mavonengine/core needs or makes possible, applied by `mavonengine upgrade`.
 *
 * A migration only changes files through `files`, so the change can be shown first, and must leave a project it
 * already ran on alone (`applies` is false afterwards). Ids are `<since>-<name>` and never change once released:
 * a project's mavonengine.json records the ones it has had.
 */
export interface MigrationContext {
  files: ProjectFiles
  versions: {
    /** The project's @mavonengine/core */
    core: string
    /** The @mavonengine/cli running the migration */
    cli?: string
  }
}

export interface Migration {
  id: string
  /** The first @mavonengine/core version the migrated project needs */
  since: string
  /** One line: what it changes */
  description: string
  applies(ctx: MigrationContext): boolean
  run(ctx: MigrationContext): void
}

const CONFIG = 'mavonengine.json'
const RUNS_MAVONENGINE_DEV_RE = /\bmavonengine\s+dev\b/
const TITLE_RE = /(<title[^>]*>)([\s\S]*?)(<\/title>)/i
const ENTITY_RE = /&(amp|lt|gt|quot|#39|apos);/g
const ENTITIES: Record<string, string> = {
  'amp': '&',
  'lt': '<',
  'gt': '>',
  'quot': '"',
  '#39': '\'',
  'apos': '\'',
}
const APP_NAME_PLACEHOLDER = '%MAVONENGINE_APP_NAME%'
const INDEX_HTML = ['client/index.html', 'index.html']

/**
 * `npm run dev` starts `mavonengine dev`, which runs the old dev script as `dev:server` and shows the dashboard.
 * Projects from before core 0.0.22 ran the game server straight from `dev`.
 */
const devScript: Migration = {
  id: '0.0.22-dev-script',
  since: '0.0.22',
  description: '`npm run dev` starts `mavonengine dev`, the old dev script becomes `dev:server`',

  applies({ files }) {
    const scripts = files.readJson<PackageJson>('package.json')?.scripts
    return typeof scripts?.dev === 'string' && scripts['dev:server'] === undefined && !RUNS_MAVONENGINE_DEV_RE.test(scripts.dev)
  },

  run({ files, versions }) {
    const pkg = files.readJson<PackageJson>('package.json')!
    // dev:server right after dev, the rest in their order
    pkg.scripts = Object.fromEntries(Object.entries(pkg.scripts ?? {}).flatMap(([name, script]) =>
      name === 'dev'
        ? [
            ['dev', 'mavonengine dev'],
            ['dev:server', script],
          ]
        : [
            [name, script],
          ]))

    if (!pkg.dependencies?.['@mavonengine/cli'] && !pkg.devDependencies?.['@mavonengine/cli']) {
      const devDependencies = { ...pkg.devDependencies, '@mavonengine/cli': versions.cli ?? 'latest' }
      pkg.devDependencies = Object.fromEntries(Object.entries(devDependencies).sort(([a], [b]) => a.localeCompare(b)))
    }

    files.writeJson('package.json', pkg)
  },
}

function titleFiles(files: ProjectFiles): { path: string, html: string, title: string }[] {
  return INDEX_HTML.flatMap((path) => {
    const html = files.read(path)
    const match = html === undefined
      ? undefined
      : TITLE_RE.exec(html)
    return match && !match[2].includes(APP_NAME_PLACEHOLDER)
      ? [
          { path, html: html!, title: match[2] },
        ]
      : []
  })
}

/**
 * The browser tab shows `appName` from mavonengine.json: index.html's title becomes the placeholder core 0.0.25
 * fills in, and the title it had becomes the appName, so the tab says the same as before.
 */
const appNameTitle: Migration = {
  id: '0.0.25-app-name-title',
  since: '0.0.25',
  description: `index.html's title becomes ${APP_NAME_PLACEHOLDER}, the title it had becomes appName in ${CONFIG}`,

  applies: ({ files }) => titleFiles(files).length > 0,

  run({ files }) {
    const found = titleFiles(files)
    for (const { path, html } of found)
      files.write(path, html.replace(TITLE_RE, `$1${APP_NAME_PLACEHOLDER}$3`))

    const config = files.readJson<MavonEngineConfig>(CONFIG) ?? { plugins: {} }
    const title = found[0].title.replace(ENTITY_RE, (_, entity: string) => ENTITIES[entity]).trim()
    if (config.appName === undefined && title) {
      config.appName = title
      files.writeJson(CONFIG, config)
    }
  },
}

/** Every migration, oldest first */
/** The package.json files a project's dependencies can be in: the client's, or the root's for a project without one */
const PACKAGE_JSONS = ['client/package.json', 'package.json']
const THREE_PERF = 'three-perf'

/**
 * Core renders with three's WebGPURenderer since 0.0.28 and shows frame stats with three's inspector, so the
 * three-perf panel (which only works with WebGLRenderer) is gone and the template no longer installs it
 */
const dropThreePerf: Migration = {
  id: '0.0.28-drop-three-perf',
  since: '0.0.28',
  description: 'Remove three-perf, which core no longer uses: frame stats come from three\'s inspector',

  applies({ files }) {
    return PACKAGE_JSONS.some((path) => {
      const pkg = files.readJson<PackageJson>(path)
      return !!(pkg?.dependencies?.[THREE_PERF] || pkg?.devDependencies?.[THREE_PERF])
    })
  },

  run({ files }) {
    for (const path of PACKAGE_JSONS) {
      const pkg = files.readJson<PackageJson>(path)
      if (!pkg?.dependencies?.[THREE_PERF] && !pkg?.devDependencies?.[THREE_PERF])
        continue
      for (const field of ['dependencies', 'devDependencies'] as const) {
        const deps = pkg[field]
        if (deps?.[THREE_PERF])
          delete deps[THREE_PERF]
      }
      files.writeJson(path, pkg)
    }
  },
}

const SERVER_PACKAGE_JSON = 'server/package.json'
/** A start script like the template's: environment variables, then node. Anything else is the project's own. */
const START_SCRIPT_RE = /^(cross-env\s+)?((?:\w+=[^\s"'&|;]*\s+)+node\s[^"'&|;]+)$/
const SETS_NODE_ENV_RE = /\bNODE_ENV=/
/** `npm run start` without arguments, with the cross-env and variables before it */
const RUNS_START_RE = /(\bcross-env\s+(?:\w+=[^\s"'&|;]*\s+)*)?\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+start(?![\w:-]|\s+-)/g
const MENTIONS_START_RE = /\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+start(?![\w:-])/
const DEV_SCRIPT_RE = /^dev(?::|$)/

/** The server's scripts with a production start, or undefined when there is nothing to change or it can't be done safely */
function productionStartScripts(scripts: Record<string, string> | undefined): Record<string, string> | undefined {
  const start = scripts?.start
  const match = typeof start === 'string' && !SETS_NODE_ENV_RE.test(start)
    ? START_SCRIPT_RE.exec(start)
    : null
  if (!match)
    return undefined

  const [, crossEnv = '', command] = match
  const changed = Object.fromEntries(Object.entries(scripts!).map(([name, script]) => {
    if (name === 'start')
      return [name, `${crossEnv}NODE_ENV=production ${command}`]
    // What dev ran through `start` until now, so it stays in development
    return DEV_SCRIPT_RE.test(name)
      ? [
          name,
          script.replace(RUNS_START_RE, (_, before?: string) => `${before ?? crossEnv}${command}`),
        ]
      : [name, script]
  }))

  // A dev script that still runs `start` would end up in production
  return Object.entries(changed).some(([name, script]) => DEV_SCRIPT_RE.test(name) && MENTIONS_START_RE.test(script))
    ? undefined
    : changed
}

/**
 * Without an admin token, core only keeps admin routes and metrics closed for certain in production: a request a bare
 * reverse proxy passed on can't be told from a local one. The server's `start` sets NODE_ENV=production for that, and
 * `dev`, which ran `start`, runs the server itself.
 */
const productionStart: Migration = {
  id: '0.0.33-production-start',
  since: '0.0.33',
  description: 'The server\'s `npm start` sets NODE_ENV=production, where admin and metrics need MAVONENGINE_ADMIN_TOKEN; dev no longer runs it',

  applies: ({ files }) => !!productionStartScripts(files.readJson<PackageJson>(SERVER_PACKAGE_JSON)?.scripts),

  run({ files }) {
    const pkg = files.readJson<PackageJson>(SERVER_PACKAGE_JSON)!
    pkg.scripts = productionStartScripts(pkg.scripts)
    files.writeJson(SERVER_PACKAGE_JSON, pkg)
  },
}

export const MIGRATIONS: Migration[] = [
  devScript,
  appNameTitle,
  dropThreePerf,
  productionStart,
]
