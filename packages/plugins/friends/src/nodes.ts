import type { NodeDefinition, PortSpec } from '@mavonengine/core/Graph/NodeRegistry'
import type { FriendAction, FriendEntry, FriendEvent, FriendTarget } from './protocol'
import { graphEvent } from './protocol'

/*
 * Logic graph nodes for friends: events for what happens to a player's friends, actions that ask, answer, remove
 * and block, and values to branch on. Registered on both sides so one graph runs anywhere.
 *
 * A player is an account id. In the browser there is only the player itself, so the Player inputs are ignored
 * there. On the server a graph says which player it means: an event's Player output, or an id the game gave it.
 */

/** What the side registering the nodes does for them */
export interface FriendsNodeSide {
  /** Do it as `player`. Not waited for: what comes of it arrives as an event */
  act(player: string, action: FriendAction, target: FriendTarget): void
  /** What `friend` is to `player`, as far as this side knows: on the server, of players who are connected */
  entry(player: string, friend: string): FriendEntry | undefined
  entries(player: string): FriendEntry[]
}

type Node = Omit<NodeDefinition, 'plugin'>

const LOGIC: NodeDefinition['kinds'] = ['logic']
const CATEGORY = 'Friends'
const exec: PortSpec = { type: 'exec', label: '' }
const player: PortSpec = { type: 'string', label: 'Player', default: '' }
const friend: PortSpec = { type: 'string', label: 'Friend', default: '' }

const EVENTS: Record<FriendEvent, { label: string, description: string }> = {
  request: { label: 'On Friend Request', description: 'When a player gets a friend request. Friend is who asked' },
  added: { label: 'On Friend Added', description: 'When two players became friends: a request was accepted' },
  removed: { label: 'On Friend Removed', description: 'When a friendship ended: one of the two removed or blocked the other' },
  online: { label: 'On Friend Online', description: 'When a friend of a player came into the game' },
  offline: { label: 'On Friend Offline', description: 'When a friend of a player left the game' },
}

const ACTIONS: { action: FriendAction, type: string, label: string, description: string, byName?: boolean }[] = [
  {
    action: 'request',
    type: 'request',
    label: 'Send Friend Request',
    description: 'Ask a player to be friends, by account id or by name. Accepts the request when they asked first',
    byName: true,
  },
  {
    action: 'accept',
    type: 'accept',
    label: 'Accept Friend Request',
    description: 'Say yes to the friend request a player sent',
  },
  {
    action: 'decline',
    type: 'decline',
    label: 'Decline Friend Request',
    description: 'Say no to the friend request a player sent',
  },
  {
    action: 'cancel',
    type: 'cancel',
    label: 'Cancel Friend Request',
    description: 'Take back a friend request that wasn\'t answered yet',
  },
  {
    action: 'remove',
    type: 'remove',
    label: 'Remove Friend',
    description: 'End a friendship',
  },
  {
    action: 'block',
    type: 'block',
    label: 'Block Player',
    description: 'Block a player, by account id or by name: no more requests from them, and a friendship with them ends',
    byName: true,
  },
  {
    action: 'unblock',
    type: 'unblock',
    label: 'Unblock Player',
    description: 'Take back a block',
  },
]

function text(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : ''
}

export function friendsNodes(side: FriendsNodeSide): Node[] {
  const events = (Object.keys(EVENTS) as FriendEvent[]).map((event): Node => ({
    type: `on.${event}`,
    label: EVENTS[event].label,
    category: CATEGORY,
    description: `${EVENTS[event].description}. In the browser for the player itself, on the server for every player`,
    kinds: LOGIC,
    trigger: graphEvent(event),
    inputs: {},
    outputs: {
      then: exec,
      player: { type: 'string', label: 'Player' },
      friend: { type: 'string', label: 'Friend' },
      name: { type: 'string', label: 'Friend Name' },
    },
    run: (_, context) => ({
      outputs: {
        player: text(context.event.player),
        friend: text(context.event.friend),
        name: text(context.event.name),
      },
    }),
  }))

  const actions = ACTIONS.map(({ action, type, label, description, byName }): Node => ({
    type,
    label,
    category: CATEGORY,
    description: `${description}. Player is who does it, on the server; in the browser it is the player itself`,
    kinds: LOGIC,
    inputs: {
      run: exec,
      player,
      friend,
      ...(byName && {
        name: { type: 'string', label: 'Friend Name', default: '' },
      }),
    },
    outputs: { then: exec },
    run: (inputs, context) => {
      const id = text(inputs.friend)
      const name = text(inputs.name)
      if (!id && !name) {
        context.log(`${label}: no friend given`)
        return
      }
      side.act(text(inputs.player), action, id
        ? { id }
        : { name })
    },
  }))

  return [
    ...events,
    ...actions,
    {
      type: 'is',
      label: 'Is Friend',
      category: CATEGORY,
      description: 'Whether a player is a friend, and in the game right now. On the server only known of players who are connected',
      kinds: LOGIC,
      inputs: { player, friend },
      outputs: {
        friends: { type: 'bool', label: 'Friends' },
        online: { type: 'bool', label: 'Online' },
        blocked: { type: 'bool', label: 'Blocked' },
      },
      eval: (inputs) => {
        const entry = side.entry(text(inputs.player), text(inputs.friend))
        return {
          friends: entry?.relation === 'friend',
          online: entry?.relation === 'friend' && entry.online,
          blocked: entry?.relation === 'blocked',
        }
      },
    },
    {
      type: 'count',
      label: 'Friend Count',
      category: CATEGORY,
      description: 'How many friends a player has, how many of them are in the game, and how many friend requests wait for an answer',
      kinds: LOGIC,
      inputs: { player },
      outputs: {
        friends: { type: 'int', label: 'Friends' },
        online: { type: 'int', label: 'Online' },
        requests: { type: 'int', label: 'Requests' },
      },
      eval: (inputs) => {
        const entries = side.entries(text(inputs.player))
        const friends = entries.filter(entry => entry.relation === 'friend')
        return {
          friends: friends.length,
          online: friends.filter(entry => entry.online).length,
          requests: entries.filter(entry => entry.relation === 'incoming').length,
        }
      },
    },
  ]
}

export function registerFriendsNodes(ctx: { registerNode(definition: Node): string }, side: FriendsNodeSide): void {
  for (const definition of friendsNodes(side))
    ctx.registerNode(definition)
}
