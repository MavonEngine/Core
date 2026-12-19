import type { KinematicCharacterController, World } from '@dimforge/rapier3d-compat'
import type winston from 'winston'
import type { SceneData, SceneSide } from './Scene/types'
import type Logger from './Utils/Logger'
import type GameObjectInterface from './World/GameObjectInterface'
import { version as RAPIER_VERSION } from '@dimforge/rapier3d-compat'
import { Raycaster, Scene, REVISION as THREE_REVISION, Timer } from 'three'
import Translations from './I18n/Translations'
import GameScene from './Scene/GameScene'
import { bootBanner } from './Utils/BootBanner'
import EventEmitter from './Utils/EventEmitter'
import { version as ENGINE_VERSION } from './version'

import BaseWorld from './World/BaseWorld'

export { ENGINE_VERSION }

let instance: BaseGame

/**
 * This is the headless representation of the game.
 * This is what the game server uses to represent the game state.
 *
 * Do not add anything related to audio or rendering here
 */
export default class BaseGame extends EventEmitter implements GameObjectInterface {
  /** Advanced once per rendered frame on the client, so `getDelta()` / `getElapsed()` read the same all frame */
  readonly clock: Timer

  logger?: winston.Logger | Logger | null

  physicsWorld?: World
  characterController?: KinematicCharacterController

  scene: Scene
  rayCaster: Raycaster
  world: BaseWorld

  /** The scene loaded with `loadScene()` */
  activeScene?: GameScene

  /**
   * The game's texts by key, per language: the project's `locales/<locale>.json`, what the game adds with
   * `translations.add()` and the defaults of its plugins. On the client `game.t()` reads them in the player's
   * language; the server passes the locale of whom the text is for, e.g. `translations.t(key, params, player.locale)`
   */
  readonly translations = new Translations()

  /** Which factories of the scene objects this game builds. The server builds no rendering */
  readonly sceneSide: SceneSide = 'server'

  protected updateCallbacks: Set<(delta: number) => void> = new Set()

  tickRate = 30
  lastTickTime = 0

  constructor(logger?: winston.Logger | Logger | null, physicsWorld?: World) {
    super()

    // eslint-disable-next-line ts/no-this-alias
    instance = this

    this.logger = logger
    this.logger?.info([
      '',
      '',
      ...bootBanner({
        version: ENGINE_VERSION,
        threeRevision: THREE_REVISION,
        rapierVersion: physicsWorld
          ? RAPIER_VERSION()
          : undefined,
        // eslint-disable-next-line node/prefer-global/process
        mode: process.env.NODE_ENV ?? 'development',
      }),
      '',
    ].join('\n'))

    this.physicsWorld = physicsWorld

    if (this.physicsWorld) {
      this.characterController = this.physicsWorld.createCharacterController(0.01)
      this.characterController.setApplyImpulsesToDynamicBodies(true)
      this.characterController.enableSnapToGround(30)

      // Don’t allow climbing slopes larger than 45 degrees.
      this.characterController.setMaxSlopeClimbAngle(45 * Math.PI / 180)

      // Automatically slide down on slopes bigger than 30 degrees.
      this.characterController.setMinSlopeSlideAngle(30 * Math.PI / 180)
    }

    this.clock = new Timer()

    this.scene = new Scene()
    this.rayCaster = new Raycaster()

    this.world = new BaseWorld()

    setInterval(() => {
      this.tick()
    }, 1000 / this.tickRate)
  }

  destroy(): void {
    this.logger?.emerg('Destroy called on server game instance')
  }

  static instance() {
    return instance
  }

  /**
   * Replace the active scene: destroy the objects of the current one and build the new one's into the world.
   * Triggers `sceneLoaded` with the scene.
   *
   * @param data the scene file's JSON
   * @param source the scene's file name without `.json`, so it can be saved back
   */
  loadScene(data: SceneData | unknown, source?: string): GameScene {
    const scene = new GameScene(data, { side: this.sceneSide, world: this.world, source })

    this.activeScene?.destroy()
    this.activeScene = scene

    this.trigger('sceneLoading', scene)
    scene.instantiate()
    this.logger?.info(`Loaded scene ${scene.name} (${scene.getEntries().filter(e => e.object).length} of ${scene.getEntries().length} objects on the ${this.sceneSide})`)
    this.trigger('sceneLoaded', scene)

    return scene
  }

  tick() {
    const tickNow = performance.now()
    this.update((tickNow - this.lastTickTime) / 1000)
    this.lastTickTime = tickNow

    this.trigger('tickComplete', performance.now() - tickNow)
  }

  onUpdate(callback: (delta: number) => void): void {
    this.updateCallbacks.add(callback)
  }

  unregisterOnUpdate(callback: (delta: number) => void): void {
    this.updateCallbacks.delete(callback)
  }

  update(delta: number): void {
    if (this.physicsWorld) {
      this.physicsWorld.timestep = delta
      this.physicsWorld.step()
    }

    this.world.update(delta)

    this.updateCallbacks.forEach(callbackFn => callbackFn(delta))
  }

  isDevMode() {
    // eslint-disable-next-line node/prefer-global/process
    return process.env.NODE_ENV !== 'production'
  }

  isProductionMode() {
    // eslint-disable-next-line node/prefer-global/process
    return process.env.NODE_ENV === 'production'
  }
}
