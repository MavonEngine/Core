import type { World } from '@dimforge/rapier3d-compat'
import type { ProjectLocales } from './I18n/locale'
import type { MessageParams, MessageTree } from './I18n/Translations'
import type NetworkManager from './Networking/Client/NetworkManager'
import type { ClientPlugin, ClientPluginContext, LoadedPlugin } from './Plugins/types'
import type { RendererParameters } from './Renderer'
import type GameScene from './Scene/GameScene'
import type { SceneData, SceneSettings, SceneSide } from './Scene/types'
import type { Asset } from './Types/Asset'
import type IEditor from './Types/IEditor'
import type GameObject from './World/GameObject'
import type { XROptions } from './XR'
import * as THREE from 'three'
import BaseGame from './BaseGame'
import { registerBrush } from './Brushes/BrushRegistry'
import Camera from './Camera'
import { triggerGraphEvent } from './Graph/Logic/logicGraphObject'
import { registerTslNode } from './Graph/Material/tslNodes'
import { pluginGraphEvent, pluginNodeType, registerNode } from './Graph/NodeRegistry'
import ClientLocale from './I18n/ClientLocale'
import { pluginMessageKey } from './I18n/Translations'
import InputManager from './InputManager'
import { pluginParticleName, registerParticle } from './Particles/System/ParticlePreviewRegistry'
import ParticleSystem from './Particles/System/ParticleSystem'
import { onPluginMessage } from './Plugins/devMessages'
import PluginHost from './Plugins/PluginHost'
import { pluginAssetBase } from './Plugins/types'
import { registerPrefab } from './Prefab/PrefabRegistry'
import Renderer from './Renderer'
import { RapierDebugRenderer } from './Renderer/PhysicsRenderer'
import { registerBuiltinSceneObjects } from './Scene/builtinSceneObjects'
import { aimAtSun, lightState, restoreLight } from './Scene/environmentSun'
import { registerSceneObject, sceneObjectKey } from './Scene/SceneObjectRegistry'
import { applySceneSettings } from './Scene/sceneSettings'
import { SCENE_NAME_RE, SCENES_DIR } from './Scene/types'
import Debug from './Utils/Debug'
import LoadingScreen from './Utils/LoadingScreen'
import Logger from './Utils/Logger'
import Resources from './Utils/Resources'
import Sizes from './Utils/Sizes'
import ClientGameWorld from './World/World'
import XR from './XR'
import './style.css'

const LEADING_SLASHES_RE = /^\/+/
const JSON_EXT_RE = /\.json$/

export default class Game extends BaseGame {
  canvas = document.createElement('canvas') as HTMLCanvasElement
  uiRoot = document.createElement('div') as HTMLDivElement

  readonly sizes: Sizes

  camera: Camera
  renderer: Renderer
  resources: Resources
  debug: Debug
  input: InputManager
  audio: THREE.Audio
  physicsDebugRender?: RapierDebugRenderer
  particleSystem: ParticleSystem

  loadingScreen: LoadingScreen

  editor?: IEditor

  /** The game server connection, once a NetworkManager was created */
  network?: NetworkManager

  /**
   * The entity this client controls, if the game sets it. Dev tools use it to match it with the server's player,
   * which the server keys by the connection's socket id
   */
  localPlayer?: GameObject

  /**
   * Optional hook invoked in dev mode after the game is initialized.
   * Set this before constructing Game to register the editor or other dev tools.
   * e.g. `Game.devModeHook = () => Editor.registerListener()`
   */
  static devModeHook?: () => void

  private static pluginsToLoad: LoadedPlugin<ClientPlugin>[] = []

  /**
   * Engine plugins to run, set before constructing Game. Usually the plugins enabled in mavonengine.json:
   * `import plugins from 'virtual:mavonengine/plugins'; Game.usePlugins(plugins)`
   */
  static usePlugins(plugins: (ClientPlugin | LoadedPlugin<ClientPlugin>)[]) {
    Game.pluginsToLoad = plugins.map((plugin, index) => 'plugin' in plugin && 'package' in plugin
      ? plugin as LoadedPlugin<ClientPlugin>
      : { package: (plugin as ClientPlugin).name ?? `plugin-${index}`, options: {}, plugin: plugin as ClientPlugin })
    // `virtual:mavonengine/plugins` also says which locale files the project has
    const locales = (plugins as { locales?: ProjectLocales }).locales
    if (locales)
      Game.useLocales(locales)
  }

  private static projectLocales?: ProjectLocales

  /**
   * The project's locale files (`locales/<locale>.json`) and its default locale, set before constructing Game.
   * `Game.usePlugins()` does it with the plugins of `virtual:mavonengine/plugins`; call it yourself only without them.
   * Messages can also be added in code, with `game.translations.add()`.
   */
  static useLocales(locales: ProjectLocales | undefined) {
    Game.projectLocales = locales
  }

  plugins: PluginHost<ClientPlugin, ClientPluginContext>

  private clientLocale: ClientLocale

  /**
   * Resolves once the messages of the player's language are loaded. `t()` returns the default language's text, or
   * the key, for what isn't loaded yet: build texts after this, or again on `localeChanged`
   */
  localesReady: Promise<void>

  declare world: ClientGameWorld

  override readonly sceneSide: SceneSide = 'client'

  /**
   * Removing the prevention of right clicking
   * for in the editor
   */
  contextMenuAbort = new AbortController()

  /**
   * @param sources The source files to load when launching the game
   */
  constructor(
    sources: Asset[],
    physicsWorld?: World,
    renderParameters: RendererParameters = {},
  ) {
    super(
      // eslint-disable-next-line node/prefer-global/process
      new Logger(process.env.NODE_ENV === 'production'
        ? 'error'
        : 'debug'),
      physicsWorld,
    )

    this.initDocument()

    this.debug = new Debug()

    window.Game = this

    this.sizes = new Sizes()

    this.sizes.on('resize', () => {
      this.resize()
    })

    this.clientLocale = new ClientLocale({
      translations: this.translations,
      project: Game.projectLocales,
      onError: message => this.logger?.error(message),
    })
    this.localesReady = Promise.resolve()

    this.plugins = this.createPluginHost()
    this.resources = new Resources([
      ...sources,
      ...this.pluginAssets(),
    ])

    this.loadingScreen = new LoadingScreen(this.resources)

    this.audio = new THREE.Audio(new THREE.AudioListener())
    this.camera = new Camera(this.audio.listener)

    this.renderer = new Renderer({
      canvas: this.canvas,
      ...renderParameters,
    })

    this.input = new InputManager()

    this.particleSystem = new ParticleSystem()

    this.physicsWorld = physicsWorld
    if (this.physicsWorld) {
      this.physicsDebugRender = new RapierDebugRenderer(this.scene, this.physicsWorld)
    }

    this.world = new ClientGameWorld()

    registerBuiltinSceneObjects()
    this.on('sceneLoaded', (scene: GameScene) => {
      this.applySceneSettings(scene.settings)
      scene.on('settingsChanged', (settings: SceneSettings) => this.applySceneSettings(settings))
    })
    // An environment map named before it loaded, or loaded while the editor is open
    const reapply = () => {
      if (this.activeScene)
        this.applySceneSettings(this.activeScene.settings)
    }
    this.resources.on('loaded', reapply)
    this.resources.on('assetsAdded', reapply)

    this.plugins.exposeApis()
    this.plugins.run('setup')
    this.on('editorBoot', () => this.plugins.run('editor'))

    // After the plugins' setup(), which adds their languages to what the game has
    this.localesReady = this.setLocale(this.clientLocale.pick(), { remember: false }).then(() => {
      if (this.isDevMode())
        this.translations.onMissing = (key, locale) => this.logger?.debug(`No translation for "${key}" in ${locale}`)
    })

    if (this.isDevMode()) {
      Game.devModeHook?.()
    }

    // The tick and physics run on their own interval, so skipping frames here for `renderer.maxFps` doesn't affect them.
    // The renderer's animation loop, not window.requestAnimationFrame, so frames keep coming during a WebXR session,
    // which only hands them out through the session
    void this.renderer.instance.setAnimationLoop((now: number) => {
      if (this.renderer.shouldRender(now)) {
        // Measured since the last rendered frame, so the skipped frames' time isn't lost
        this.clock.update(now)
        const delta = this.clock.getDelta()

        this.particleSystem.update(delta)
        // For what has to move every displayed frame rather than every tick, like the view in VR: moving the camera
        // rig at the tick rate while a headset shows 72 - 120 frames a second makes the world judder
        this.trigger('beforeRender', delta)
        this.renderer.update(delta)
      }
    })
  }

  /**
   * Let the game be played in a VR headset through WebXR. Adds an "Enter VR" button unless `button` is false,
   * then call `xr.enter()` from your own UI instead.
   * Triggers `xrSessionStart` and `xrSessionEnd` on the game.
   */
  enableXR(options: XROptions = {}): XR {
    this.xr ??= new XR(this.renderer, this, options)
    return this.xr
  }

  /** Set once `enableXR()` was called */
  xr?: XR

  /**
   * The language the game runs in for this player, e.g. `de`: what they picked with `setLocale()`, else the best the
   * game has for their browser's languages, else the game's default locale. The game server is told, as `player.locale`
   */
  get locale(): string {
    return this.clientLocale.locale
  }

  /** The languages the game has messages in, for a language picker */
  get locales(): string[] {
    return this.clientLocale.available
  }

  /**
   * Switch the game to `locale`, or the closest it has (`de-AT` → `de`), and load its messages. Kept for the player's
   * next visit unless `remember` is false. Triggers `localeChanged` with the locale once the messages are there, also
   * when it didn't change: rebuild what shows text there. Resolves with the locale in use
   */
  async setLocale(locale: string, { remember = true } = {}): Promise<string> {
    const used = await this.clientLocale.use(locale, remember)
    document.documentElement.lang = used
    this.trigger('localeChanged', used)
    return used
  }

  /**
   * The text of `key` in the player's language, with `params` filled in: `game.t('menu.greeting', { name })`. The
   * default language's text when theirs has none, and the key itself when no language has. See `Translations`
   */
  t(key: string, params?: MessageParams): string {
    return this.translations.t(key, params, this.locale)
  }

  private createPluginHost() {
    // eslint-disable-next-line ts/no-this-alias
    const game = this
    const host: PluginHost<ClientPlugin, ClientPluginContext> = new PluginHost<ClientPlugin, ClientPluginContext>(Game.pluginsToLoad, loaded => ({
      package: loaded.package,
      options: loaded.options,
      game,
      logger: game.logger,
      get editor() {
        return game.editor
      },
      assetUrl: path => `${pluginAssetBase(loaded.package)}${path.replace(LEADING_SLASHES_RE, '')}`,
      registerPrefab: prefab => registerPrefab({ ...prefab, plugin: loaded.package }),
      registerBrush: brush => registerBrush({ ...brush, plugin: loaded.package }),
      registerParticle: (name, entry) => {
        const key = pluginParticleName(loaded.package, name)
        registerParticle(key, { label: name, ...entry, plugin: loaded.package })
        return key
      },
      registerNode: (definition, tsl) => {
        const type = pluginNodeType(loaded.package, definition.type)
        registerNode({ ...definition, type, plugin: loaded.package })
        if (tsl)
          registerTslNode(type, tsl)
        return type
      },
      triggerGraphEvent: (event, payload) => triggerGraphEvent(pluginGraphEvent(loaded.package, event), payload),
      plugin: <T>(pkg: string) => host.api(pkg) as T | undefined,
      registerSceneObject: (definition) => {
        registerSceneObject({ ...definition, plugin: loaded.package })
        return sceneObjectKey({ ...definition, plugin: loaded.package })
      },
      onDevMessage: (event, handler) => onPluginMessage(loaded.package, event, handler),
      translations: (messages: Record<string, MessageTree>) => {
        for (const [locale, tree] of Object.entries(messages))
          game.translations.add(locale, tree, 'defaults', pluginMessageKey(loaded.package, ''))
      },
      t: (key, params, locale) => game.translations.t(pluginMessageKey(loaded.package, key), params, locale ?? game.locale),
    }), this.logger, 'client')
    return host
  }

  /**
   * The plugins' resources. In a release, those whose files were left out (prefabs the project doesn't use) are skipped.
   */
  private pluginAssets(): Asset[] {
    const shipped = new Map(this.plugins.plugins.map(p => [p.package, p.shippedAssets && new Set(p.shippedAssets)]))

    return this.plugins.collect('assets').flatMap(({ plugin, result: assets }) => {
      const pkg = plugin.package
      return assets.filter((asset) => {
        const files = shipped.get(pkg)
        if (!files)
          return true

        const base = pluginAssetBase(pkg)
        const paths = Array.isArray(asset.path)
          ? asset.path
          : [asset.path]
        const missing = paths.some(path => path.startsWith(base) && !files.has(path.slice(base.length)))
        if (missing)
          this.logger?.debug(`Plugin ${pkg}: skipping asset ${asset.name}, it is not part of this release`)
        return !missing
      })
    })
  }

  private initDocument() {
    document.body.appendChild(this.canvas)
    this.uiRoot.setAttribute('id', 'ui')
    this.uiRoot.style.opacity = '0'
    this.canvas.parentNode!.insertBefore(this.uiRoot, this.canvas)

    // Prevent drag event in firefox triggering a screengrab / image drag from the current canvas state
    this.canvas.setAttribute('draggable', 'false')
    this.canvas.addEventListener('mousedown', (e) => {
      e.preventDefault()
      // preventDefault also cancels the browser's default focus handling, so do
      // it by hand: blur whatever had focus (e.g. a chat input) and focus this
      // window, otherwise clicking back into an embedded iframe never
      // returns keyboard input to the game.
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body)
        active.blur()
      window.focus()
    })
    document.getElementsByTagName('body')[0].setAttribute('onContextMenu', 'return false;')

    /**
     * Prevent right click context menu
     */
    document.addEventListener('contextmenu', (e) => {
      e.preventDefault()
    }, {
      signal: this.contextMenuAbort.signal,
    })

    queueMicrotask(() => this.trigger('documentReady'))
  }

  static override instance(): Game {
    return super.instance() as Game
  }

  /**
   * Fetch a scene and load it once the resources are loaded, since scene objects may use them.
   *
   * @param scene a scene name, loaded from `/scenes/<name>.json`, a URL, or the scene data itself
   */
  async openScene(scene: string | SceneData): Promise<GameScene> {
    if (typeof scene !== 'string') {
      await this.resourcesReady()
      return this.loadScene(scene)
    }

    const isName = SCENE_NAME_RE.test(scene)
    const url = isName
      ? `/${SCENES_DIR}/${scene}.json`
      : scene
    const response = await fetch(url, { cache: 'no-store' })
    if (!response.ok)
      throw new Error(`Could not load scene ${url}: ${response.status} ${response.statusText}`)

    const data: unknown = await response.json()
    await this.resourcesReady()

    const source = isName
      ? scene
      : url.split('/').pop()?.replace(JSON_EXT_RE, '')
    return this.loadScene(data, source && SCENE_NAME_RE.test(source)
      ? source
      : undefined)
  }

  /** Resolves once every resource has loaded */
  resourcesReady(): Promise<void> {
    if (this.resources.loaded >= this.resources.toLoad)
      return Promise.resolve()
    return new Promise(resolve => this.resources.on('loaded', () => resolve()))
  }

  /** The environment map the active scene's settings put on the scene */
  private sceneEnvironment?: THREE.Texture

  /** What the world's sun light was before the environment map's sun took it over, to put back */
  private sunBefore?: ReturnType<typeof lightState>

  private applySceneSettings(settings: SceneSettings) {
    this.sceneEnvironment = applySceneSettings(this.scene, settings, this.resources.items, this.sceneEnvironment)

    // The environment map's sun, for shadows: the world's sun light points from it
    const light = this.world?.environment?.sunLight
    if (!light)
      return
    const environment = settings.environment
    if (this.sceneEnvironment && environment?.sun) {
      this.sunBefore ??= lightState(light)
      if (aimAtSun(light, this.sceneEnvironment, environment, this.scene.environmentRotation))
        return
    }
    if (this.sunBefore) {
      restoreLight(light, this.sunBefore)
      this.sunBefore = undefined
    }
  }

  private resize() {
    this.camera.resize()
    this.renderer.resize()
  }

  override update(delta: number) {
    if (this.editor) {
      this.editor.update(delta)
    }

    this.loadingScreen.update(delta)

    this.input.update()

    super.update(delta)
    this.plugins.run('update', delta)

    this.physicsDebugRender?.update()
    this.camera.update(delta)
  }
}
