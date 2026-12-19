import type { NodeDefinition, PortSpec } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { AccountInfo } from './protocol'

/*
 * Logic graph nodes for accounts. Registered on both sides, so the editor knows them and a graph runs anywhere, but
 * each does something on one side only: a graph in the browser knows the player's own account and its logins, one on
 * the server which accounts connect. Graphs have no values for other players, so there is no account "of" an entity.
 */

/** The plugin's graph events, fired with the plugin context's `triggerGraphEvent()` */
export const LOGIN_EVENT = 'login'
export const LOGOUT_EVENT = 'logout'
export const CONNECTED_EVENT = 'connected'
export const DISCONNECTED_EVENT = 'disconnected'

/** What the side registering the nodes does for them. All unset on the server */
export interface AuthNodeSide {
  account?(): AccountInfo | undefined
  logout?(): Promise<unknown>
  playAsGuest?(): Promise<unknown>
}

type Register = (definition: Omit<NodeDefinition, 'plugin'>) => string

const LOGIC: NodeDefinition['kinds'] = ['logic']
const CATEGORY = 'Accounts'
const exec: PortSpec = { type: 'exec', label: '' }

/** What the nodes say of an account: never its email, which a graph has no business with */
const ACCOUNT_OUTPUTS: Record<string, PortSpec> = {
  id: { type: 'string', label: 'Account Id' },
  name: { type: 'string', label: 'Name' },
  guest: { type: 'bool', label: 'Is Guest' },
}

/** An account as the payload of a graph event, and as a node's outputs */
export function accountValues(account: { id?: unknown, name?: unknown, guest?: unknown } | undefined): Record<string, GraphValue> {
  return {
    id: typeof account?.id === 'string'
      ? account.id
      : '',
    name: typeof account?.name === 'string'
      ? account.name
      : '',
    guest: account?.guest === true,
  }
}

export function authNodes(pkg: string, side: AuthNodeSide): Omit<NodeDefinition, 'plugin'>[] {
  const event = (type: string, label: string, name: string, description: string): Omit<NodeDefinition, 'plugin'> => ({
    type,
    label,
    category: CATEGORY,
    description,
    kinds: LOGIC,
    // `<package>:<event>`, what the plugin context's triggerGraphEvent() fires
    trigger: `${pkg}:${name}`,
    inputs: {},
    outputs: {
      then: exec,
      ...ACCOUNT_OUTPUTS,
    },
    run: (_, context) => ({
      outputs: accountValues(context.event),
    }),
  })

  return [
    {
      type: 'account',
      label: 'Get Account',
      category: CATEGORY,
      description: 'The account the player is logged in as: e.g. show guests a hint to register. Client only: on the server nobody is logged in',
      kinds: LOGIC,
      inputs: {},
      outputs: {
        loggedIn: { type: 'bool', label: 'Logged In' },
        ...ACCOUNT_OUTPUTS,
      },
      eval: () => {
        const account = side.account?.()
        return {
          loggedIn: !!account,
          ...accountValues(account),
        }
      },
    },
    event('onLogin', 'On Login', LOGIN_EVENT, 'When the player logs in, registers, starts as a guest or a guest becomes a full account. Not for a session kept from an earlier visit: read Get Account on start for that. Client only'),
    event('onLogout', 'On Logout', LOGOUT_EVENT, 'When the player logs out, or the server no longer takes the session. With the account it was. Client only'),
    {
      type: 'logout',
      label: 'Log Out',
      category: CATEGORY,
      description: 'Log the player out. A guest loses its account. Client only',
      kinds: LOGIC,
      inputs: { run: exec },
      outputs: { then: exec },
      run: (_, context) => {
        side.logout?.().catch((err: unknown) => context.log(`Log Out: ${(err as Error)?.message ?? err}`))
      },
    },
    {
      type: 'guest',
      label: 'Play as Guest',
      category: CATEGORY,
      description: 'Make a guest account for a player who isn\'t logged in, when the server takes guests. Goes on right away: On Login runs once the account is there. Client only',
      kinds: LOGIC,
      inputs: { run: exec },
      outputs: { then: exec },
      run: (_, context) => {
        if (side.account?.())
          return
        side.playAsGuest?.().catch((err: unknown) => context.log(`Play as Guest: ${(err as Error)?.message ?? err}`))
      },
    },
    event('onConnected', 'On Account Connected', CONNECTED_EVENT, 'When a player joins the game, with the account they are logged in as. Server only'),
    event('onDisconnected', 'On Account Disconnected', DISCONNECTED_EVENT, 'When a player leaves the game, with their account. Server only'),
  ]
}

/** Add the nodes through the plugin context's `registerNode`, which cores before 0.0.28 lack */
export function registerAuthNodes(ctx: { package: string, registerNode?: Register }, side: AuthNodeSide): void {
  if (typeof ctx.registerNode !== 'function')
    return
  for (const definition of authNodes(ctx.package, side))
    ctx.registerNode(definition)
}
