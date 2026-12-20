/*
 * What the game and the server say to each other about friends, over the game's own connection. Everything is from
 * the point of view of the account a connection is logged in as: its friends, the requests to and from it, and who
 * it blocked. Being blocked by someone else is never told.
 */

/** What another account is to this one */
export type Relation = 'friend' | 'incoming' | 'outgoing' | 'blocked'

/** Another account, as this one sees it */
export interface FriendEntry {
  /** The other account's id */
  id: string
  /** Its name when it last connected, its id when the server never saw it */
  name: string
  /** `incoming` and `outgoing` are friend requests that wait for an answer */
  relation: Relation
  /** Whether it is in the game right now. Only told of friends, false for everyone else */
  online: boolean
  /** ISO time it became this: asked, accepted or blocked */
  since: string
}

/** Something that happened to this account's friends, for a toast or a logic graph */
export type FriendEvent = 'request' | 'added' | 'removed' | 'online' | 'offline'

export const FRIEND_EVENTS: FriendEvent[] = [
  'request',
  'added',
  'removed',
  'online',
  'offline',
]

/** What an account does about another */
export type FriendAction = 'request' | 'accept' | 'decline' | 'cancel' | 'remove' | 'block' | 'unblock'

export const FRIEND_ACTIONS: FriendAction[] = [
  'request',
  'accept',
  'decline',
  'cancel',
  'remove',
  'block',
  'unblock',
]

/** Why an action wasn't done */
export type FriendError
  = | 'invalid'
    | 'not-found'
    | 'ambiguous'
    | 'self'
    | 'guest'
    | 'already-friends'
    | 'already-requested'
    | 'no-request'
    | 'not-friends'
    | 'not-blocked'
    | 'blocked'
    | 'unavailable'
    | 'limit'
    | 'rate-limited'
    | 'no-database'
    | 'failed'

/** Whom an action is about: by account id, or by name for someone the player only knows by name */
export interface FriendTarget {
  id?: string
  name?: string
}

/** The server sends the account's entries when the game connects, in parts: `ListMessage` */
export const LIST_MESSAGE = 'friends:list'
/** The server tells the game one entry changed: `UpdateMessage` */
export const UPDATE_MESSAGE = 'friends:update'
/** The game asks for an action: `ActionRequest` */
export const ACTION_MESSAGE = 'friends:do'
/** The server answers it: `ActionResult` */
export const RESULT_MESSAGE = 'friends:result'

export interface ListMessage {
  entries: FriendEntry[]
  /** The first part: what the game knew before is out of date */
  first: boolean
  /** The last part: the list is complete */
  last: boolean
}

export interface UpdateMessage {
  /** The other account */
  id: string
  /** What it is now, null when it is nothing to this account any more */
  entry: FriendEntry | null
  /** What happened, when it is something to tell the player */
  event?: FriendEvent
  /** The other account's name, also when there is no entry left */
  name: string
}

export interface ActionRequest extends FriendTarget {
  requestId: string
  action: FriendAction
}

export interface ActionResult {
  requestId: string
  ok: boolean
  error?: FriendError
  /** The error in words, to show the player */
  message?: string
  /** What the other account is to this one now, null for nothing */
  entry?: FriendEntry | null
}

/** Entries per `LIST_MESSAGE`, so a long list stays within what one message may carry */
export const LIST_PAGE = 50
/** Longest request id, account id and name the server takes */
export const MAX_REQUEST_ID = 64
export const MAX_ID = 255
export const MAX_NAME = 64

/** The game events the client plugin triggers: `game.on(FRIENDS_CHANGE_EVENT, …)`, `game.on(FRIEND_EVENT, (e: FriendNotice) => …)` */
export const FRIENDS_CHANGE_EVENT = 'friends:change'
export const FRIEND_EVENT = 'friends:event'

/** What a listener for friend events gets */
export interface FriendNotice {
  type: FriendEvent
  /** The other account */
  friend: { id: string, name: string }
}

/** The logic graph event a friend event fires, with `{ player, friend, name }` as its payload */
export function graphEvent(event: FriendEvent): string {
  return `friends:${event}`
}
