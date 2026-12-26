import type { AddressInfo } from 'node:net'
import type { ViteDevServer } from 'vite'
import type { PluginInfo } from '../../src/Plugins/types'
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { build, createLogger, createServer } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatBuildSummary } from '../../src/Plugins/buildSummary'
import { DEV_CONTROL_TOKEN_HEADER, PLUGIN_INSTALL_PATH } from '../../src/Plugins/install'
import { readConfig } from '../../src/Plugins/ProjectConfig'
import { BRUSHES_PATH, GRAPH_SAVE_PATH, GRAPHS_LIST_PATH, PLUGINS_INFO_PATH, PREFAB_USED_PATH, SCENE_SAVE_PATH, VEGETATION_PATH } from '../../src/Plugins/types'
import { APP_NAME_PLACEHOLDER, entryVersions, fillAppName, generatePluginsModule, mavonEnginePlugins } from '../../src/Plugins/vite'
import { installPlugin, tempProject, writeConfig, writeFile } from './fixtures'

let root: string

const forest = {
  target: 'both' as const,
  client: './client.js',
  server: './server.js',
  assets: {
    shared: ['bark.txt'],
    prefabs: {
      Tree: ['tree.txt'],
      Rock: ['rock.txt'],
    },
  },
}

beforeEach(() => {
  root = tempProject()
  installPlugin(root, 'forest', forest, {
    'client.js': 'export default { name: "Forest" }',
    'server.js': 'export default {}',
    'assets/bark.txt': 'bark',
    'assets/tree.txt': 'tree',
    'assets/rock.txt': 'rock',
    'graphs/sway.graph.json': '{"version":1,"kind":"logic","name":"sway","nodes":[],"edges":[],"parameters":[]}',
    'brushes/ferns.brush.json': '{"kind":"scatter","entries":[{"asset":"fern"}]}',
  })
  writeConfig(root, {
    plugins: {
      forest: {
        prefabs: ['Tree'],
        options: { density: 2 },
      },
    },
  })
  writeFile(join(root, 'client', 'index.html'), '<script type="module" src="./main.js"></script>')
  writeFile(join(root, 'client', 'main.js'), 'import plugins from \'virtual:mavonengine/plugins\'\nwindow.plugins = plugins\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('generatePluginsModule', () => {
  it('imports each entry and exports the loaded plugins', () => {
    const code = generatePluginsModule([
      {
        package: 'forest',
        entry: '/x/forest/client.js',
        options: { a: 1 },
      },
    ])

    expect(code).toBe([
      'import plugin0 from "/x/forest/client.js"',
      '',
      'export default [',
      '  { package: "forest", options: {"a":1}, plugin: plugin0 },',
      ']',
      '',
    ].join('\n'))
  })

  it('adds the shipped assets in a release', () => {
    const code = generatePluginsModule([
      { package: 'forest', entry: '/x/client.js', options: {} },
    ], new Map([
      [
        'forest',
        ['tree.txt'],
      ],
    ]))

    expect(code).toContain('shippedAssets: ["tree.txt"]')
  })

  it('exports an empty list without plugins', () => {
    expect(generatePluginsModule([])).toBe('\nexport default [\n]\n')
  })

  it('says which locale files the project has, only when it has translations', () => {
    const plugins = [
      { package: 'forest', entry: '/x/client.js', options: {} },
    ]

    const code = generatePluginsModule(plugins, undefined, undefined, {
      default: 'en',
      available: ['de', 'en'],
    })
    expect(code).toContain('plugins.locales = {"default":"en","available":["de","en"]}')
    expect(code).toContain('export default plugins')

    expect(generatePluginsModule(plugins, undefined, undefined, { default: 'de', available: [] })).toContain('"default":"de"')
    expect(generatePluginsModule(plugins, undefined, undefined, { default: 'en', available: [] })).not.toContain('locales')
  })

  it('imports each entry under its version in dev, so a rebuilt plugin gets a new url', () => {
    const code = generatePluginsModule([
      { package: 'forest', entry: '/x/forest/client.js', options: {} },
      { package: 'rocks', entry: '/x/rocks/client.js', options: {} },
    ], undefined, new Map([
      [
        '/x/forest/client.js',
        1700000000000,
      ],
    ]))

    expect(code).toContain('import plugin0 from "/x/forest/client.js?mtime=1700000000000"')
    expect(code).toContain('import plugin1 from "/x/rocks/client.js"')
  })
})

describe('entryVersions', () => {
  it('is when each entry was last written, and leaves out one that is missing', () => {
    const entry = join(root, 'node_modules', 'forest', 'client.js')
    utimesSync(entry, new Date(1700000000000), new Date(1700000000000))

    const versions = entryVersions([
      { entry },
      {
        entry: join(root, 'missing.js'),
      },
    ])

    expect([...versions]).toEqual([
      [
        entry,
        1700000000000,
      ],
    ])
  })
})

describe('fillAppName', () => {
  it('fills in the game\'s name, escaped, and MavonEngine without one', () => {
    expect(fillAppName(`<title>${APP_NAME_PLACEHOLDER}</title><h1>${APP_NAME_PLACEHOLDER}</h1>`, 'Tom & <Jerry>')).toBe('<title>Tom &amp; &lt;Jerry&gt;</title><h1>Tom &amp; &lt;Jerry&gt;</h1>')
    expect(fillAppName(`<title>${APP_NAME_PLACEHOLDER}</title>`, undefined)).toBe('<title>MavonEngine</title>')
    expect(fillAppName(`<title>${APP_NAME_PLACEHOLDER}</title>`, '  ')).toBe('<title>MavonEngine</title>')
    expect(fillAppName('<title>My own</title>', 'Space Game')).toBe('<title>My own</title>')
  })
})

describe('formatBuildSummary', () => {
  it('adds MB behind sizes of 1 MB or more, with the columns aligned', () => {
    const summary = formatBuildSummary([
      { file: 'a.js', bytes: 2000, gzipBytes: 500 },
      { file: 'hero.glb', bytes: 1_792_836 },
    ], [], 'dist', true)

    expect(stripVTControlCharacters(summary).split('\n').slice(1)).toEqual([
      'dist/a.js           2.00 kB           │ gzip:     0.50 kB',
      'dist/hero.glb   1,792.84 kB (1.79 MB)',
      'Total, 2 files  1,794.84 kB (1.79 MB) │ gzip: 1,793.34 kB (1.79 MB)',
    ])
  })
})

describe('build', () => {
  const titledPage = `<!doctype html><html><head><title>${APP_NAME_PLACEHOLDER}</title></head><body><script type="module" src="./main.js"></script></body></html>`

  it('writes the game\'s name into the built page', async () => {
    writeConfig(root, {
      plugins: {
        forest: {
          prefabs: ['Tree'],
        },
      },
      appName: 'Space & <Game>',
    })
    writeFile(join(root, 'client', 'index.html'), titledPage)
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    const html = readFileSync(join(outDir, 'index.html'), 'utf8')
    expect(html).toContain('<title>Space &amp; &lt;Game&gt;</title>')
    expect(html).not.toContain(APP_NAME_PLACEHOLDER)
    // The dev bridge stays out of a release
    expect(html).not.toContain('dev-bridge')
  })

  it('names a game without an appName MavonEngine', async () => {
    writeFile(join(root, 'client', 'index.html'), titledPage)
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<title>MavonEngine</title>')
  })

  it('bundles the client entries and ships only the assets of used prefabs', async () => {
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect(readFileSync(join(outDir, 'plugins', 'forest', 'bark.txt'), 'utf8')).toBe('bark')
    expect(readFileSync(join(outDir, 'plugins', 'forest', 'tree.txt'), 'utf8')).toBe('tree')
    expect(existsSync(join(outDir, 'plugins', 'forest', 'rock.txt'))).toBe(false)

    const js = readdirSync(join(outDir, 'assets')).filter(f => f.endsWith('.js')).map(f => readFileSync(join(outDir, 'assets', f), 'utf8')).join('\n')
    expect(js).toContain('Forest')
    expect(js).toContain('"tree.txt"')
    expect(js).toContain('density')
  })

  it('ships the scene files', async () => {
    writeFile(join(root, 'scenes', 'main.json'), '{"version":1,"name":"main","objects":[]}')
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect((JSON.parse(readFileSync(join(outDir, 'scenes', 'main.json'), 'utf8')) as { name: string }).name).toBe('main')
  })

  it('lists the files from public/ below Vite\'s summary, with the total of everything served', async () => {
    writeFile(join(root, 'client', 'public', 'models', 'hero.glb'), 'x'.repeat(2500))
    writeFile(join(root, 'client', 'public', 'data.json'), 'x'.repeat(1500))
    writeFile(join(root, 'client', 'public', 'old.js.map'), '{}')
    const outDir = join(root, 'client', 'dist')
    const lines: string[] = []
    const customLogger = createLogger('info')
    customLogger.info = (message) => {
      lines.push(...stripVTControlCharacters(message).split('\n'))
    }
    await build({
      root: join(root, 'client'),
      customLogger,
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    const start = lines.indexOf('[mavonengine] From the public directory:')
    expect(start).toBeGreaterThan(lines.findIndex(line => line.includes('index.html')))
    expect(lines[start + 1]).toMatch(/^dist\/data\.json +1\.50 kB │ gzip: +0\.0\d kB$/)
    expect(lines[start + 2]).toMatch(/^dist\/models\/hero\.glb +2\.50 kB$/)

    const served = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.endsWith('.map'))
      .map(entry => readFileSync(join(entry.parentPath, entry.name)).length)
    const total = (served.reduce((sum, bytes) => sum + bytes, 0) / 1000).toFixed(2)
    expect(lines[start + 3]).toMatch(new RegExp(`^Total, ${served.length} files +${total.replace('.', '\\.')} kB │ gzip: +[\\d.]+ kB$`))
  })

  it('ships the translations and tells the game which there are', async () => {
    writeFile(join(root, 'locales', 'en.json'), '{"menu":{"play":"Play"}}')
    writeFile(join(root, 'locales', 'de.json'), '{"menu":{"play":"Spielen"}}')
    writeFile(join(root, 'locales', 'notes.json'), '{}')
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect((JSON.parse(readFileSync(join(outDir, 'locales', 'de.json'), 'utf8')) as { menu: { play: string } }).menu.play).toBe('Spielen')
    expect(readdirSync(join(outDir, 'locales')).sort()).toEqual(['de.json', 'en.json'])
    const js = readdirSync(join(outDir, 'assets')).filter(f => f.endsWith('.js')).map(f => readFileSync(join(outDir, 'assets', f), 'utf8')).join('\n')
    expect(js.replace(/\s/g, '')).toMatch(/"?available"?:\["de","en"\]/)
  })

  it('ships the files plugins imported that the scenes use, fetched again by release() when missing', async () => {
    installPlugin(root, 'quarry', {
      target: 'client',
      client: './client.js',
      dev: './dev.js',
    }, {
      'client.js': 'export default { name: "Quarry" }',
      // Imports granite and marble; only granite is used. marble.txt is on disk, granite.txt is fetched again
      'dev.js': `import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export default {
  release(ctx) {
    const files = []
    for (const name of ['granite', 'marble']) {
      if (!ctx.usesResource('quarry_' + name))
        continue
      const file = join(ctx.filesDir, name + '.txt')
      if (!existsSync(file)) {
        mkdirSync(ctx.filesDir, { recursive: true })
        writeFileSync(file, 'fetched ' + name)
      }
      files.push(name + '.txt')
    }
    files.push('missing.txt')
    return files
  },
}
`,
    })
    writeConfig(root, {
      plugins: { quarry: {} },
    })
    writeFile(join(root, '.mavonengine', 'plugins', 'quarry', 'files', 'marble.txt'), 'marble')
    // The scene names the graph, the graph samples the texture
    writeFile(join(root, 'scenes', 'main.json'), JSON.stringify({
      version: 1,
      name: 'main',
      objects: [
        {
          id: 'floor',
          type: 'Primitive:Plane',
          props: { materialGraph: 'stone' },
        },
      ],
    }))
    writeFile(join(root, 'graphs', 'stone.graph.json'), JSON.stringify({
      version: 1,
      kind: 'material',
      name: 'stone',
      nodes: [
        {
          id: 't',
          type: 'texture.sample',
          values: { texture: 'quarry_granite' },
        },
      ],
      edges: [],
      parameters: [],
    }))

    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect(readFileSync(join(outDir, 'plugins', 'quarry', 'granite.txt'), 'utf8')).toBe('fetched granite')
    expect(existsSync(join(outDir, 'plugins', 'quarry', 'marble.txt'))).toBe(false)
    expect(existsSync(join(outDir, 'plugins', 'quarry', 'missing.txt'))).toBe(false)
    // The game is told which ones shipped, to skip the rest
    const js = readdirSync(join(outDir, 'assets')).filter(f => f.endsWith('.js')).map(f => readFileSync(join(outDir, 'assets', f), 'utf8')).join('\n')
    expect(js).toContain('"granite.txt"')
  })

  it('ships the graph files', async () => {
    writeFile(join(root, 'graphs', 'lava.graph.json'), '{"version":1,"kind":"material","name":"lava","nodes":[],"edges":[],"parameters":[]}')
    const outDir = join(root, 'client', 'dist')
    await build({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      build: { outDir, minify: false },
    })

    expect((JSON.parse(readFileSync(join(outDir, 'graphs', 'lava.graph.json'), 'utf8')) as { kind: string }).kind).toBe('material')
    // And the plugins' under graphs/<package>/
    expect((JSON.parse(readFileSync(join(outDir, 'graphs', 'forest', 'sway.graph.json'), 'utf8')) as { kind: string }).kind).toBe('logic')
  })
})

describe('dev server', () => {
  let vite: ViteDevServer
  let base: string
  let http: ReturnType<typeof createHttpServer>

  beforeEach(async () => {
    vite = await createServer({
      root: join(root, 'client'),
      logLevel: 'silent',
      configFile: false,
      plugins: [
        mavonEnginePlugins(),
      ],
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    })
    http = createHttpServer(vite.middlewares)
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise(resolve => http.close(resolve))
    await vite.close()
  })

  it('fills in the game\'s name on every page, so a new name shows on the next reload', async () => {
    writeFile(join(root, 'client', 'index.html'), `<!doctype html><html><head><title>${APP_NAME_PLACEHOLDER}</title></head><body></body></html>`)
    writeConfig(root, { plugins: {}, appName: 'Space Game' })
    expect(await (await fetch(`${base}/`)).text()).toContain('<title>Space Game</title>')

    writeConfig(root, { plugins: {}, appName: 'Space Game 2' })
    const html = await (await fetch(`${base}/`)).text()
    expect(html).toContain('<title>Space Game 2</title>')
    // The dev bridge is still there in dev
    expect(html).toContain('dev-bridge')
  })

  it('keeps the page working with a mavonengine.json it can\'t read', async () => {
    writeFile(join(root, 'client', 'index.html'), `<!doctype html><html><head><title>${APP_NAME_PLACEHOLDER}</title></head><body></body></html>`)
    writeConfig(root, '{ not json')
    expect(await (await fetch(`${base}/`)).text()).toContain('<title>MavonEngine</title>')
  })

  it('serves every plugin asset, used or not', async () => {
    const tree = await fetch(`${base}/plugins/forest/tree.txt`)
    const rock = await fetch(`${base}/plugins/forest/rock.txt`)

    expect(tree.status).toBe(200)
    expect(await tree.text()).toBe('tree')
    expect(await rock.text()).toBe('rock')
  })

  it('serves the files a plugin imported into the project from its files directory', async () => {
    writeFile(join(root, '.mavonengine', 'plugins', 'forest', 'files', 'imported', 'pine.txt'), 'pine')
    const res = await fetch(`${base}/plugins/forest/imported/pine.txt`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('pine')
    // Its own assets come first
    expect(await (await fetch(`${base}/plugins/forest/tree.txt`)).text()).toBe('tree')
  })

  it('does not serve files outside the assets directory', async () => {
    const res = await fetch(`${base}/plugins/forest/%2e%2e/package.json`)

    expect(await res.text()).not.toContain('"mavonengine"')
  })

  it('lists the project\'s plugins with what their package says, read anew on every request', async () => {
    writeFile(join(root, 'node_modules', 'forest', 'README.md'), '# Forest\n\nTrees and rocks.')

    const res = await fetch(`${base}${PLUGINS_INFO_PATH}`)
    const { root: listedRoot, plugins } = await res.json() as { root: string, plugins: PluginInfo[] }

    expect(res.status).toBe(200)
    expect(listedRoot).toBe(root)
    expect(plugins).toEqual([
      {
        package: 'forest',
        enabled: true,
        installed: true,
        version: '1.0.0',
        target: 'both',
        readme: '# Forest\n\nTrees and rocks.',
        declaredPrefabs: ['Tree', 'Rock'],
        usedPrefabs: ['Tree'],
      },
    ])

    // A plugin added to mavonengine.json shows up without restarting the dev server
    writeConfig(root, {
      plugins: {
        forest: {},
        missing: { enabled: false },
      },
    })
    const again = await (await fetch(`${base}${PLUGINS_INFO_PATH}`)).json() as { plugins: PluginInfo[] }
    expect(again.plugins.map(plugin => [plugin.package, plugin.enabled, plugin.installed])).toEqual([
      ['forest', true, true],
      ['missing', false, false],
    ])
  })

  describe('installing packages', () => {
    let control: ReturnType<typeof createHttpServer>
    let received: { url?: string, token?: string | string[], body?: string }[]

    const install = (packages: unknown, headers: Record<string, string> = {}) => fetch(`${base}${PLUGIN_INSTALL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ packages }),
    })

    /** Stands in for the `mavonengine dev` process that started the dev server */
    beforeEach(async () => {
      received = []
      control = createHttpServer((req, res) => {
        let body = ''
        req.on('data', chunk => body += chunk)
        req.on('end', () => {
          received.push({ url: req.url, token: req.headers[DEV_CONTROL_TOKEN_HEADER], body })
          res.setHeader('Content-Type', 'application/json')
          if (req.url === '/status') {
            res.end(JSON.stringify({
              job: {
                id: 1,
                packages: ['forest'],
                status: 'installing',
                output: 'added 1 package',
              },
            }))
          }
          else {
            res.statusCode = 202
            res.end(JSON.stringify({
              job: {
                id: 2,
                packages: (JSON.parse(body) as { packages: unknown }).packages,
                status: 'installing',
                output: '',
              },
            }))
          }
        })
      })
      await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
      vi.stubEnv('MAVONENGINE_DEV_CONTROL_URL', `http://127.0.0.1:${(control.address() as AddressInfo).port}`)
      vi.stubEnv('MAVONENGINE_DEV_CONTROL_TOKEN', 'secret')
    })

    afterEach(async () => {
      vi.unstubAllEnvs()
      await new Promise(resolve => control.close(resolve))
    })

    it('hands an install to the mavonengine dev process that started it', async () => {
      const res = await install(['@acme/weather', 'forest@1.2.0'])

      expect(res.status).toBe(202)
      expect(await res.json()).toEqual({
        job: {
          id: 2,
          packages: ['@acme/weather', 'forest@1.2.0'],
          status: 'installing',
          output: '',
        },
      })
      expect(received).toEqual([
        {
          url: '/install',
          token: 'secret',
          body: JSON.stringify({
            packages: ['@acme/weather', 'forest@1.2.0'],
          }),
        },
      ])
    })

    it('says whether packages can be installed and how the last install goes', async () => {
      const status = await (await fetch(`${base}${PLUGIN_INSTALL_PATH}`)).json()

      expect(status).toEqual({
        available: true,
        job: {
          id: 1,
          packages: ['forest'],
          status: 'installing',
          output: 'added 1 package',
        },
      })
      expect(received).toEqual([
        { url: '/status', token: 'secret', body: '' },
      ])
    })

    it('can\'t install without mavonengine dev', async () => {
      vi.stubEnv('MAVONENGINE_DEV_CONTROL_URL', '')

      const status = await (await fetch(`${base}${PLUGIN_INSTALL_PATH}`)).json() as { available: boolean, reason: string }
      const res = await install(['forest'])

      expect(status.available).toBe(false)
      expect(status.reason).toContain('mavonengine dev')
      expect(res.status).toBe(409)
      expect(received).toEqual([])
    })

    it('refuses what a shell or the package manager could read as more than a package', async () => {
      for (const packages of [
        ['forest; rm -rf ~'],
        ['--global'],
        ['a b'],
        ['forest@^1.0.0'],
        ['$(whoami)'],
        [],
        'forest',
        [7],
      ]) {
        const res = await install(packages)
        expect(res.status, JSON.stringify(packages)).toBe(400)
      }

      expect(received).toEqual([])
    })

    it('refuses requests a tunnel or reverse proxy passed on', async () => {
      const res = await install(['forest'], { 'X-Forwarded-For': '203.0.113.9', 'Sec-Fetch-Site': 'same-origin' })

      expect(res.status).toBe(403)
      expect(received).toEqual([])
    })

    it('refuses requests another site makes from the browser', async () => {
      const crossSite = await install(['forest'], { 'Sec-Fetch-Site': 'cross-site' })
      const otherOrigin = await install(['forest'], { Origin: 'https://evil.example' })
      // What a form or a no-cors request can send without the browser asking first
      const plainText = await fetch(`${base}${PLUGIN_INSTALL_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          packages: ['forest'],
        }),
      })

      expect(crossSite.status).toBe(403)
      expect(otherOrigin.status).toBe(403)
      expect(plainText.status).toBe(415)
      expect(received).toEqual([])

      // The page itself may
      expect((await install(['forest'], { 'Sec-Fetch-Site': 'same-origin', 'Origin': base })).status).toBe(202)
    })
  })

  it('records the prefabs the editor places in mavonengine.json', async () => {
    const post = (body: unknown) => fetch(`${base}${PREFAB_USED_PATH}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })

    const first = await post({ plugin: 'forest', prefab: 'Rock' })
    const again = await post({ plugin: 'forest', prefab: 'Rock' })

    expect(await first.json()).toEqual({ recorded: true })
    expect(await again.json()).toEqual({ recorded: false })
    expect(readConfig(root).plugins.forest.prefabs).toEqual(['Tree', 'Rock'])
    // The rest of the entry is kept
    expect(readConfig(root).plugins.forest.options).toEqual({ density: 2 })
  })

  it.each([
    SCENE_SAVE_PATH,
    GRAPH_SAVE_PATH,
    BRUSHES_PATH,
    VEGETATION_PATH,
    PREFAB_USED_PATH,
  ])('refuses to save what another site posts to %s', async (path) => {
    // An empty object gets past the guard and is then malformed, so 400 means it was let in
    const post = async (headers: Record<string, string>) => (await fetch(`${base}${path}`, { method: 'POST', headers, body: '{}' })).status

    expect(await post({ 'Sec-Fetch-Site': 'cross-site' })).toBe(403)
    expect(await post({ Origin: 'https://evil.example' })).toBe(403)
    expect(await post({ 'Sec-Fetch-Site': 'same-origin', 'Origin': base })).toBe(400)
    expect(await post({})).toBe(400)
  })

  it('rejects malformed prefab-used requests', async () => {
    const res = await fetch(`${base}${PREFAB_USED_PATH}`, { method: 'POST', body: '{"plugin": 1}' })

    expect(res.status).toBe(400)
  })

  describe('scenes', () => {
    const scene = {
      version: 1,
      name: 'main',
      settings: {},
      objects: [
        {
          id: 'box_1',
          type: 'Primitive:Box',
          transform: {
            position: [1, 2, 3],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
          },
        },
      ],
    }
    const save = (body: unknown) => fetch(`${base}${SCENE_SAVE_PATH}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })

    it('saves a scene to scenes/<name>.json in the project root and serves it back', async () => {
      const res = await save({ name: 'main', scene })

      expect(res.status).toBe(200)
      expect(JSON.parse(readFileSync(join(root, 'scenes', 'main.json'), 'utf8'))).toEqual(scene)
      expect(existsSync(join(root, 'scenes', 'main.json.tmp'))).toBe(false)

      const served = await fetch(`${base}/scenes/main.json`)
      expect(served.headers.get('cache-control')).toBe('no-store')
      expect(await served.json()).toEqual(scene)
    })

    it('rejects names that could leave the scenes directory', async () => {
      for (const name of ['../evil', 'a/b', '', 'x.json']) {
        const res = await save({ name, scene })
        expect(res.status).toBe(400)
      }
      expect(existsSync(join(root, 'evil.json'))).toBe(false)
    })

    it('rejects invalid scenes and keeps the file as it was', async () => {
      await save({ name: 'main', scene })
      const res = await save({
        name: 'main',
        scene: {
          objects: [
            { type: 'Primitive:Box' },
          ],
        },
      })

      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toContain('needs an "id"')
      expect(JSON.parse(readFileSync(join(root, 'scenes', 'main.json'), 'utf8'))).toEqual(scene)
    })

    it('leaves requests for scenes that do not exist to vite', async () => {
      const res = await fetch(`${base}/scenes/missing.json`)
      expect(res.headers.get('cache-control')).not.toBe('no-store')
    })
  })

  describe('graphs', () => {
    const graph = {
      version: 1,
      kind: 'material',
      name: 'lava',
      nodes: [
        {
          id: 'out',
          type: 'material.output',
          position: [0, 0],
        },
      ],
      edges: [],
      parameters: [],
    }
    const save = (body: unknown) => fetch(`${base}${GRAPH_SAVE_PATH}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })

    it('saves a graph to graphs/<name>.graph.json, serves it back and lists it', async () => {
      const res = await save({ name: 'lava', graph })

      expect(res.status).toBe(200)
      expect(JSON.parse(readFileSync(join(root, 'graphs', 'lava.graph.json'), 'utf8'))).toEqual(graph)

      const served = await fetch(`${base}/graphs/lava.graph.json`)
      expect(served.headers.get('cache-control')).toBe('no-store')
      expect(await served.json()).toEqual(graph)

      const list = await (await fetch(`${base}${GRAPHS_LIST_PATH}`)).json() as { graphs: unknown[] }
      expect(list.graphs).toContainEqual({ name: 'lava', kind: 'material' })
    })

    it('serves and lists the graphs plugins ship, under their package, and won\'t save over them', async () => {
      const served = await fetch(`${base}/graphs/forest/sway.graph.json`)
      expect(served.status).toBe(200)
      expect((await served.json() as { kind: string }).kind).toBe('logic')

      const list = await (await fetch(`${base}${GRAPHS_LIST_PATH}`)).json() as { graphs: unknown[] }
      expect(list.graphs).toContainEqual({ name: 'forest:sway', kind: 'logic', plugin: 'forest' })

      expect((await save({ name: 'forest:sway', graph })).status).toBe(400)
      expect((await fetch(`${base}/graphs/forest/missing.graph.json`)).headers.get('cache-control')).not.toBe('no-store')
    })

    it('rejects bad names and invalid graphs', async () => {
      for (const name of ['../evil', 'a/b', '']) {
        const res = await save({ name, graph })
        expect(res.status).toBe(400)
      }
      const res = await save({
        name: 'lava',
        graph: { kind: 'shader' },
      })
      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toContain('"kind" must be one of')
    })
  })

  describe('brushes', () => {
    const post = (body: unknown) => fetch(`${base}${BRUSHES_PATH}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })

    it('saves a brush to brushes/<name>.brush.json, lists it and deletes it', async () => {
      const res = await post({
        name: 'forest',
        brush: {
          entries: [
            { asset: 'fern', density: 8 },
          ],
        },
      })
      expect(res.status).toBe(200)
      const file = join(root, 'brushes', 'forest.brush.json')
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { name: string, entries: unknown[] }
      expect(saved.name).toBe('forest')
      expect(saved.entries[0]).toMatchObject({ asset: 'fern', density: 8, collision: true })

      const list = await (await fetch(`${base}${BRUSHES_PATH}`)).json() as { brushes: { name: string }[] }
      expect(list.brushes.map(b => b.name)).toContain('forest')
      expect(list.brushes).toContainEqual(expect.objectContaining({ name: 'forest:ferns', plugin: 'forest' }))
      // A plugin's can't be saved over
      expect((await post({ name: 'forest:ferns', brush: {} })).status).toBe(400)

      expect((await post({ name: 'forest', delete: true })).status).toBe(200)
      expect(existsSync(file)).toBe(false)
    })

    it('rejects bad names and other kinds of brush', async () => {
      for (const name of ['../evil', 'a/b', ''])
        expect((await post({ name, brush: {} })).status).toBe(400)
      expect((await post({
        name: 'x',
        brush: { kind: 'sculpt' },
      })).status).toBe(400)
    })
  })

  describe('translations', () => {
    it('serves the project\'s locale files fresh, and 404 for a locale it has none for', async () => {
      writeFile(join(root, 'locales', 'de.json'), '{"menu":{"play":"Spielen"}}')

      const served = await fetch(`${base}/locales/de.json`)
      expect(served.headers.get('cache-control')).toBe('no-store')
      expect(await served.json()).toEqual({
        menu: { play: 'Spielen' },
      })

      const missing = await fetch(`${base}/locales/fr.json`)
      expect(missing.status).toBe(404)
      expect(missing.headers.get('content-type')).toBe('application/json')
    })

    it('leaves /locales alone in a project without a locales directory', async () => {
      const res = await fetch(`${base}/locales/de.json`)
      expect(res.headers.get('content-type')).not.toBe('application/json')
    })

    it('tells the game which locales there are, and reloads the page when one changes', async () => {
      writeConfig(root, {
        plugins: { forest: {} },
        defaultLocale: 'de',
      })
      writeFile(join(root, 'locales', 'de.json'), '{}')
      const first = await vite.transformRequest('virtual:mavonengine/plugins')
      expect(first?.code).toContain('plugins.locales = {"default":"de","available":["de"]}')

      const send = vi.spyOn(vite.ws, 'send')
      writeFile(join(root, 'locales', 'en.json'), '{}')
      vite.watcher.emit('add', join(root, 'locales', 'en.json'))

      expect(send).toHaveBeenCalledWith({ type: 'full-reload' })
      const second = await vite.transformRequest('virtual:mavonengine/plugins')
      expect(second?.code).toContain('"available":["de","en"]')

      send.mockClear()
      vite.watcher.emit('change', join(root, 'scenes', 'main.json'))
      expect(send).not.toHaveBeenCalled()
    })
  })

  it('serves the virtual module without shipped assets in dev', async () => {
    const result = await vite.transformRequest('virtual:mavonengine/plugins')

    expect(result?.code).toContain('"forest"')
    expect(result?.code).not.toContain('shippedAssets')
  })

  it('imports a plugin under its build\'s version, and reloads the page when it is rebuilt', async () => {
    const entry = join(root, 'node_modules', 'forest', 'client.js')
    utimesSync(entry, new Date(1700000000000), new Date(1700000000000))
    const first = await vite.transformRequest('virtual:mavonengine/plugins')
    expect(first?.code).toContain('client.js?mtime=1700000000000')

    const send = vi.spyOn(vite.ws, 'send')
    utimesSync(entry, new Date(1700000005000), new Date(1700000005000))
    vite.watcher.emit('change', entry)

    expect(send).toHaveBeenCalledWith({ type: 'full-reload' })
    const second = await vite.transformRequest('virtual:mavonengine/plugins')
    expect(second?.code).toContain('client.js?mtime=1700000005000')
  })
})
