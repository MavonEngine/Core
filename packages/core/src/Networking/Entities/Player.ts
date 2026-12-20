import type { ServerChannel } from '@geckos.io/server'
import type { Notifiable, NotificationLike } from '../../Notifications/Notifiable'
import type { Identity } from '../identity'
import { notify } from '../../Notifications/Notifiable'
import { identityOf } from '../identity'
import NetworkedLivingActor from '../NetworkedLivingActor'

/**
 * What the transport knows about a player's connection.
 */
export interface PlayerConnectionInfo {
  /** Remote IP of the WebRTC connection, null until ICE picks a candidate pair */
  address: string | null
  /** Round trip time in ms, null until measured */
  rttMs: number | null
  bytesSent: number
  bytesReceived: number
}

/**
 * Base class for connected clients / Players
 */
export default abstract class Player extends NetworkedLivingActor implements Notifiable {
  $typeName = 'player'

  /** A player is notified as its account */
  readonly notifiableType = 'account'

  trackedEntities = new Set<string>()

  /**
   * Epoch ms the player was created. On the server that is when its client connected.
   */
  connectedAt = Date.now()

  /**
   * The client's channel. Set by the server on connection, undefined for bots and on the client.
   */
  channel?: ServerChannel

  /**
   * Who the player is, as the project's auth plugin said when it connected. Undefined without an auth plugin, for a
   * client it let in without one, for bots and on the client (see `NetworkManager.identity` there).
   */
  get identity(): Identity | undefined {
    return identityOf(this.channel)
  }

  /**
   * The language the player's game runs in, e.g. `de`: for texts the server sends them, as in
   * `game.translations.t(key, params, player.locale)`. Set by the server when the client connects (the best the game
   * has for its browser's languages) and when its game says which it uses. Undefined for bots and on the client (see
   * `game.locale` there): `t()` then answers in the game's default locale
   */
  locale?: string

  /** The player's account, undefined without one (no auth plugin, or let in without an account) */
  notifiableId(): string | undefined {
    return this.identity?.id
  }

  /**
   * Send the player a notification, through the server's notifications plugin such as `@mavonengine/notifications`.
   * It goes to the player's account, so it also reaches the player's other connections. Without a notifications
   * plugin nothing is sent, and that is logged.
   */
  notify(notification: NotificationLike): Promise<void> {
    return notify(this, notification)
  }

  private _lastProcessedSequenceId = 0

  private _displayName: string | null = null

  get lastProcessedSequenceId() {
    return this._lastProcessedSequenceId
  }

  /**
   * Human readable name, shown in tools like the CLI dashboard.
   * Falls back to the id until the game sets one.
   */
  get displayName(): string {
    return this._displayName ?? this.id
  }

  /**
   * Pass null to fall back to the id again.
   */
  setDisplayName(name: string | null) {
    this._displayName = name
  }

  /**
   * Live details of the client's WebRTC connection, null without one.
   */
  get connection(): PlayerConnectionInfo | null {
    const peer = this.channel?.webrtcConnection?.peerConnection
    if (!peer)
      return null

    // node-datachannel throws once the peer connection is closed
    try {
      const rtt = peer.rtt()
      return {
        address: peer.getSelectedCandidatePair()?.remote.address ?? null,
        rttMs: rtt >= 0
          ? rtt
          : null,
        bytesSent: peer.bytesSent(),
        bytesReceived: peer.bytesReceived(),
      }
    }
    catch {
      return {
        address: null,
        rttMs: null,
        bytesSent: 0,
        bytesReceived: 0,
      }
    }
  }

  updateLastProcessedSequenceId(sequenceId: number) {
    this._lastProcessedSequenceId = sequenceId
  }

  override networkedFieldCallbacks(): Record<string, (value: unknown) => void> {
    return {
      ...super.networkedFieldCallbacks(),
      lastProcessedSequenceId: sequenceId => this._lastProcessedSequenceId = sequenceId as number,
    }
  }

  public override serialize() {
    return {
      ...super.serialize(),
      $typeName: this.$typeName,
      lastProcessedSequenceId: this.lastProcessedSequenceId,
    }
  }
}
