import type { ClientPluginContext } from '../src/Plugins/types'

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Game from '../src/Game'
import { getParticle, particleLabel, unregisterParticle } from '../src/Particles/System/ParticlePreviewRegistry'
import { getPrefab, unregisterPrefab } from '../src/Prefab/PrefabRegistry'
import Resources from '../src/Utils/Resources'

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three')
  return {
    ...actual,
    Timer: vi.fn().mockImplementation(function () {
      return {
        update: vi.fn(),
        getDelta: vi.fn().mockReturnValue(0.016),
      }
    }),
    Audio: vi.fn().mockImplementation(function () { return { listener: {} } }),
    AudioListener: vi.fn().mockImplementation(function () { return {} }),
  }
})

const mockCamera = {
  resize: vi.fn(),
  update: vi.fn(),
}
const mockRenderer = {
  instance: {
    setAnimationLoop: vi.fn<(render: (time: number) => void) => void>(),
  },
  resize: vi.fn(),
  update: vi.fn(),
  shouldRender: vi.fn().mockReturnValue(true),
}
const mockResources = {
  on: vi.fn(),
}
const mockSizes = {
  on: vi.fn<(event: string, handler: () => void) => void>(),
}
const mockDebug = {}
const mockLoadingScreen = {
  update: vi.fn(),
}
const mockLogger = {
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  emerg: vi.fn(),
}
const mockParticleSystem = {
  update: vi.fn(),
}
const mockInputManager = {
  update: vi.fn(),
}
const mockClientGameWorld = {
  update: vi.fn(),
  entities: {
    items: new Map(),
  },
}

vi.mock('../src/Camera', () => ({
  default: vi.fn(function () {
    return mockCamera
  }),
}))
vi.mock('../src/Renderer', () => ({
  default: vi.fn(function () {
    return mockRenderer
  }),
}))
vi.mock('../src/Utils/Resources', () => ({
  default: vi.fn(function () {
    return mockResources
  }),
}))
vi.mock('../src/Utils/Sizes', () => ({
  default: vi.fn(function () {
    return mockSizes
  }),
}))
vi.mock('../src/Utils/Debug', () => ({
  default: vi.fn(function () {
    return mockDebug
  }),
}))
vi.mock('../src/Utils/LoadingScreen', () => ({
  default: vi.fn(function () {
    return mockLoadingScreen
  }),
}))
vi.mock('../src/Utils/Logger', () => ({
  default: vi.fn(function () {
    return mockLogger
  }),
}))
vi.mock('../src/Particles/System/ParticleSystem', () => ({
  default: vi.fn(function () {
    return mockParticleSystem
  }),
}))
vi.mock('../src/InputManager', () => ({
  default: vi.fn(function () {
    return mockInputManager
  }),
}))
vi.mock('../src/World/World', () => ({
  default: vi.fn(function () {
    return mockClientGameWorld
  }),
}))
vi.mock('../src/Renderer/PhysicsRenderer', () => ({
  RapierDebugRenderer: vi.fn(function () {
    return {
      update: vi.fn(),
    }
  }),
}))
vi.mock('../src/Editor', () => ({
  default: {
    registerListener: vi.fn(),
  },
}))

describe('game', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', vi.fn())
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('initializes all subsystems on construction', () => {
    const game = new Game([])
    expect(game.camera).toBeDefined()
    expect(game.renderer).toBeDefined()
    expect(game.resources).toBeDefined()
    expect(game.sizes).toBeDefined()
    expect(game.input).toBeDefined()
    expect(game.particleSystem).toBeDefined()
    expect(game.loadingScreen).toBeDefined()
    expect(game.world).toBeDefined()
  })

  it('renders through the renderer\'s animation loop, skipping the frames it limits', () => {
    void new Game([])

    expect(mockRenderer.instance.setAnimationLoop).toHaveBeenCalledTimes(1)
    const render = mockRenderer.instance.setAnimationLoop.mock.calls[0][0]

    mockRenderer.shouldRender.mockReturnValueOnce(false)
    render(8)
    expect(mockRenderer.update).not.toHaveBeenCalled()
    expect(mockParticleSystem.update).not.toHaveBeenCalled()

    render(16)

    expect(mockRenderer.shouldRender).toHaveBeenLastCalledWith(16)
    expect(mockRenderer.update).toHaveBeenCalledWith(0.016)
    expect(mockParticleSystem.update).toHaveBeenCalledWith(0.016)
  })

  it('triggers beforeRender on each rendered frame, before rendering', () => {
    const game = new Game([])
    const render = mockRenderer.instance.setAnimationLoop.mock.calls[0][0]
    const beforeRender = vi.fn(() => expect(mockRenderer.update).not.toHaveBeenCalled())
    game.on('beforeRender', beforeRender)

    mockRenderer.shouldRender.mockReturnValueOnce(false)
    render(8)
    expect(beforeRender).not.toHaveBeenCalled()

    render(16)
    expect(beforeRender).toHaveBeenCalledWith(0.016)
    expect(mockRenderer.update).toHaveBeenCalled()
  })

  describe('plugins', () => {
    afterEach(() => {
      Game.usePlugins([])
    })

    it('loads plugin assets with the game, from /plugins/<package>/', () => {
      Game.usePlugins([
        {
          package: 'forest',
          options: {},
          plugin: {
            assets: ctx => [
              {
                name: 'tree',
                type: 'gltfModel',
                path: ctx.assetUrl('/models/tree.glb'),
              },
            ],
          },
        },
      ])

      void new Game([
        { name: 'pine', type: 'gltfModel', path: '/pine.glb' },
      ])

      expect(vi.mocked(Resources)).toHaveBeenLastCalledWith([
        { name: 'pine', type: 'gltfModel', path: '/pine.glb' },
        { name: 'tree', type: 'gltfModel', path: '/plugins/forest/models/tree.glb' },
      ])
    })

    it('skips assets left out of the release', () => {
      Game.usePlugins([
        {
          package: 'forest',
          options: {},
          shippedAssets: ['models/tree.glb'],
          plugin: {
            assets: ctx => [
              {
                name: 'tree',
                type: 'gltfModel',
                path: ctx.assetUrl('models/tree.glb'),
              },
              {
                name: 'rock',
                type: 'gltfModel',
                path: ctx.assetUrl('models/rock.glb'),
              },
              {
                name: 'sky',
                type: 'cubeTexture',
                path: ['/sky/px.png'],
              },
            ],
          },
        },
      ])

      void new Game([])

      expect(vi.mocked(Resources).mock.lastCall![0].map(a => a.name)).toEqual(['tree', 'sky'])
    })

    it('sets plugins up once the world exists and updates them every frame', () => {
      const setup = vi.fn()
      const update = vi.fn()
      Game.usePlugins([
        { name: 'hud', setup, update },
      ])

      const game = new Game([])
      game.update(0.016)

      expect(setup).toHaveBeenCalledWith(expect.objectContaining({ package: 'hud', game }))
      expect(update).toHaveBeenCalledWith(0.016, expect.anything())
    })

    it('gives plugins each other\'s api, ready in setup() whatever their order', () => {
      let toast: ((text: string) => void) | undefined
      const shown: string[] = []
      Game.usePlugins([
        {
          package: 'quests',
          options: {},
          plugin: {
            setup: (ctx) => {
              toast = ctx.plugin<{ show(text: string): void }>('toasts')?.show
              expect(ctx.plugin('missing')).toBeUndefined()
            },
          },
        },
        {
          package: 'toasts',
          options: {},
          plugin: {
            api: () => ({
              show: (text: string) => void shown.push(text),
            }),
          },
        },
      ])

      void new Game([])
      toast!('Quest done')

      expect(shown).toEqual(['Quest done'])
    })

    it('registers plugin prefabs under the plugin', () => {
      Game.usePlugins([
        {
          package: 'forest',
          options: {},
          plugin: {
            setup: ctx => ctx.registerPrefab({
              name: 'Tree',
              spawn: vi.fn(),
            }),
          },
        },
      ])

      void new Game([])

      expect(getPrefab('forest:Tree')?.plugin).toBe('forest')
      unregisterPrefab('forest:Tree')
    })

    it('registers plugin particle effects under the plugin', () => {
      let key: string | undefined
      Game.usePlugins([
        {
          package: 'weather',
          options: {},
          plugin: {
            setup: (ctx) => {
              key = ctx.registerParticle('Hail', {
                preview: {
                  cameraPosition: [0, 0, 5],
                  cameraTarget: [0, 0, 0],
                },
                spawn: vi.fn(),
              })
            },
          },
        },
      ])

      void new Game([])

      expect(key).toBe('weather:Hail')
      expect(getParticle('weather:Hail')).toMatchObject({ plugin: 'weather', label: 'Hail' })
      expect(particleLabel('weather:Hail')).toBe('Hail')
      unregisterParticle('weather:Hail')
    })

    it('runs the editor hook when the editor boots', () => {
      const editorHook = vi.fn()
      Game.usePlugins([
        { editor: editorHook },
      ])
      const game = new Game([])
      const editor = {
        update: vi.fn(),
      } as never

      game.editor = editor
      game.trigger('editorBoot', editor)

      expect(editorHook).toHaveBeenCalledWith(expect.objectContaining({ editor }))
    })
  })

  it('appends canvas to document body', () => {
    const game = new Game([])
    expect(document.body.contains(game.canvas)).toBe(true)
  })

  it('inserts uiRoot div into the document', () => {
    const game = new Game([])
    expect(document.getElementById('ui')).not.toBeNull()
    expect(game.uiRoot.id).toBe('ui')
  })

  it('canvas has draggable=false set', () => {
    const game = new Game([])
    expect(game.canvas.getAttribute('draggable')).toBe('false')
  })

  it('instance() returns the Game singleton', () => {
    const game = new Game([])
    expect(Game.instance()).toBe(game)
  })

  it('update() calls loadingScreen.update and camera.update with delta', () => {
    const game = new Game([])
    game.update(0.016)
    expect(mockLoadingScreen.update).toHaveBeenCalledWith(0.016)
    expect(mockCamera.update).toHaveBeenCalledWith(0.016)
  })

  it('update() polls input before updating the world', () => {
    const game = new Game([])
    game.update(0.016)
    expect(mockInputManager.update).toHaveBeenCalled()
    expect(mockInputManager.update.mock.invocationCallOrder[0])
      .toBeLessThan(mockClientGameWorld.update.mock.invocationCallOrder[0])
  })

  describe('translations', () => {
    const files: Record<string, unknown> = {
      '/locales/en.json': {
        menu: { play: 'Play', quit: 'Quit' },
      },
      '/locales/de.json': {
        'menu': { play: 'Spielen' },
        'forest:tree': 'Baum',
      },
    }

    beforeEach(() => {
      localStorage.clear()
      vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
        ok: url in files,
        status: url in files
          ? 200
          : 404,
        statusText: '',
        json: async () => files[url],
      })))
    })

    afterEach(() => {
      Game.usePlugins([])
      Game.useLocales(undefined)
    })

    it('runs in the default language without translations', async () => {
      const game = new Game([])
      await game.localesReady

      expect(game.locale).toBe('en')
      expect(game.t('menu.play')).toBe('menu.play')
      expect(fetch).not.toHaveBeenCalled()
    })

    it('loads the project\'s messages and switches language', async () => {
      const plugins = Object.assign([
        {
          package: 'forest',
          options: {},
          plugin: {
            setup: (ctx: ClientPluginContext) => ctx.translations({
              en: { tree: 'Tree', leaf: 'Leaf' },
            }),
          },
        },
      ], {
        locales: {
          default: 'en',
          available: ['de', 'en'],
        },
      })
      Game.usePlugins(plugins)
      const game = new Game([])
      const changed = vi.fn()
      game.on('localeChanged', changed)
      await game.localesReady

      expect(game.locale).toBe('en')
      expect(game.locales).toEqual(['de', 'en'])
      expect(game.t('menu.play')).toBe('Play')
      expect(changed).toHaveBeenCalledWith('en')

      expect(await game.setLocale('de-AT')).toBe('de')
      expect(game.t('menu.play')).toBe('Spielen')
      expect(game.t('menu.quit')).toBe('Quit')
      expect(document.documentElement.lang).toBe('de')
      expect(changed).toHaveBeenLastCalledWith('de')

      // The plugin's own text, the project's translation of it, and its fallback
      const ctx = game.plugins.contextOf('forest')!
      expect(ctx.t('tree')).toBe('Baum')
      expect(ctx.t('leaf')).toBe('Leaf')
      expect(ctx.t('tree', undefined, 'en')).toBe('Tree')

      // Remembered for the next visit
      expect(new Game([]).locale).toBe('de')
    })
  })

  it('update() calls editor.update when editor is set', () => {
    const game = new Game([])
    const mockEditor = {
      update: vi.fn(),
    }
    game.editor = mockEditor as never
    game.update(0.016)
    expect(mockEditor.update).toHaveBeenCalledWith(0.016)
  })

  it('resize() propagates to camera and renderer', () => {
    const game = new Game([])
    game['resize']()
    expect(mockCamera.resize).toHaveBeenCalled()
    expect(mockRenderer.resize).toHaveBeenCalled()
  })

  it('fires resize when sizes emits resize event', () => {
    const _game = new Game([])
    const [event, handler] = mockSizes.on.mock.calls[0]
    expect(event).toBe('resize')
    handler()
    expect(mockCamera.resize).toHaveBeenCalled()
    expect(mockRenderer.resize).toHaveBeenCalled()
  })
})
