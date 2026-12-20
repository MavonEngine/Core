export enum ServerCommand {
  SV_PONG = 'sv_pong',
  SV_STATE = 'sv_state',
  SV_REMOVE_ENTITY = 'sv_remove_entity',
  /** Dev only: the state sync (a `SyncSnapshot`) for the editor's sync overlay, sent when it changed. See CL_SYNC_WATCH */
  SV_SYNC = 'sv_sync',
}
export enum ClientCommand {
  CL_PING = 'cl_ping',
  /**
   * The client booted the editor. The server removes its player and keeps sending it the world state,
   * so the editor shows the live game without being a player.
   */
  CL_EDITOR = 'cl_editor',
  /**
   * Dev only: `{ watch: true }` to be sent the state sync (SV_SYNC) now and whenever it changes, `{ watch: false }` to
   * stop. What the editor's sync overlay and Network panel show, without asking GET /api/game/dev/net/sync over and over
   */
  CL_SYNC_WATCH = 'cl_sync_watch',
  /**
   * `{ locale }`: the language the client's game runs in (`game.locale`), sent once connected and when the player
   * switches. The server keeps it as `player.locale`
   */
  CL_LOCALE = 'cl_locale',
}

export type Command = ClientCommand | ServerCommand

export interface CommandPacket<T extends Command | string> {
  type: T
  sequenceId?: number
}

/**
 * The world as one client should see it, sent every server tick
 */
export interface StatePacket<TEntity = unknown> extends CommandPacket<ServerCommand.SV_STATE> {
  /**
   * The entities that changed, are new to this client, are its own player or are due their periodic refresh: an
   * entity that did none of these since it was last sent is left out, and stays as the client has it
   */
  entities: TEntity[]
  /**
   * The id of every entity this client is synced, those left out of `entities` included. An entity not in it is out
   * of the client's sync distance (or gone): the client can drop it
   */
  tracked: string[]
  /** Number of the server tick this state was taken in. Goes up by one per tick, so a gap means a lost packet */
  tick: number
  /** Epoch ms on the server when the state was taken */
  serverTime: number
  /**
   * Sequence id of the last input of the receiving client that the server processed before this state.
   * Inputs after it are not in this state yet. Null for a client without a player, like the editor.
   */
  ack: number | null
}

/**
 * A command as the server's `onCommand()` gets it: the engine's and the game's own (`T` is its name), and the id of the
 * player whose connection sent it, which the server sets
 */
export interface IncomingClientCommandPacket<T extends Command | string = Command | string> extends CommandPacket<T> {
  playerId: string
}
