import NetworkedEntityFactory from '@mavonengine/core/Networking/NetworkedEntityFactory'
import { syncStateStack } from '@mavonengine/core/Networking/syncState'
import BasePlayer from '@template/server/Base/Player'
import { Vector3 } from 'three'
import IdleState from '../Player/IdleState'
import WalkingState from '../Player/WalkingState'
import useNetworkState from '../UI/composables/useNetworkState'
import PlayerGraphicsComponent from './Player/PlayerGraphicsComponent'
import PlayerLabel from './Player/PlayerLabel'

export default class Character extends BasePlayer {
  graphicalComponent: PlayerGraphicsComponent
  private label: PlayerLabel

  readonly isLocalPlayer: boolean

  constructor(id: string, isLocalPlayer: boolean, spawn = new Vector3()) {
    super(id, spawn)
    this.isLocalPlayer = isLocalPlayer

    this.graphicalComponent = new PlayerGraphicsComponent(this, {
      // Re-enter the current state so animations start now that the model is ready
      onReady: () => this.state.at(-1)?.enter(),
    })
    this.graphicalComponent.init()

    this.label = new PlayerLabel(this, isLocalPlayer ? 'You' : 'Player', isLocalPlayer)

    if (!isLocalPlayer) {
      const { networkState } = useNetworkState()
      networkState.value.players++
    }
  }

  /** Called by GameSyncManager when this player sends a chat. */
  showChatBubble(message: string) {
    this.label.showChatBubble(message)
  }

  override update(delta: number): void {
    this.rigidBody!.setTranslation({ x: this.position.x, y: this.position.y, z: this.position.z }, true)

    this.graphicalComponent.update(delta)
    this.label.update(delta)
  }

  override networkedFieldCallbacks(): Record<string, (value: unknown) => void> {
    return {
      ...super.networkedFieldCallbacks(),
      name: (v) => {
        if (v && !this.name) {
          this.label.setName(v as string)
          this.name = v as string
        }
      },
    }
  }

  private stateFactories = {
    idleState: (entity: BasePlayer) => new IdleState(entity),
    walkingState: (entity: BasePlayer) => new WalkingState(entity),
  }

  /**
   * Applied on the client when server state arrives.
   */
  override updateFromNetwork(data: Record<string, unknown>): void {
    super.updateFromNetwork(data)

    syncStateStack(this, data.state as { stateName: string }[], this.stateFactories)
  }

  override destroy(): void {
    if (!this.isLocalPlayer) {
      const { networkState } = useNetworkState()
      networkState.value.players--
    }

    this.graphicalComponent.destroy()
    this.label.destroy()
    super.destroy()
  }
}

// Registered on import, not in the constructor: an editor opened from the main menu never builds a player of its
// own, and without this it couldn't create the other players the server sends. `$typeName` is an instance field
NetworkedEntityFactory.instance.register('player', (data) => {
  const d = data as ReturnType<BasePlayer['serialize']>
  return new Character(d.id, false, new Vector3(d.position.x, d.position.y, d.position.z))
})
