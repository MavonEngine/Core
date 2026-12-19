import type { NodeDefinition, PortSpec } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'

/*
 * Logic graph nodes for logins through a provider. Registered on both sides, so the editor knows them and a graph
 * loads anywhere, but they only do something in the browser. A login that worked is the auth plugin's On Login.
 */

/** The plugin's graph event for a login that didn't work, fired with the plugin context's `triggerGraphEvent()` */
export const FAILED_EVENT = 'failed'

/** Why a login didn't work, for the nodes */
export interface LoginFailure {
  code: string
  message: string
}

/** What the side registering the nodes does for them. All unset on the server */
export interface OAuthNodeSide {
  /** Leave for the provider's login page. A login that can't be started is the side's to report, as On Login Failed */
  loginWith?(provider: string, link: boolean): void
  /** The last login that didn't work since the page loaded */
  failure?(): LoginFailure | undefined
}

type Register = (definition: Omit<NodeDefinition, 'plugin'>) => string

const LOGIC: NodeDefinition['kinds'] = ['logic']
const CATEGORY = 'Accounts'
const exec: PortSpec = { type: 'exec', label: '' }

const FAILURE_OUTPUTS: Record<string, PortSpec> = {
  code: { type: 'string', label: 'Code' },
  message: { type: 'string', label: 'Message' },
}

export function failureValues(failure: { code?: unknown, message?: unknown } | undefined): Record<string, GraphValue> {
  return {
    code: typeof failure?.code === 'string'
      ? failure.code
      : '',
    message: typeof failure?.message === 'string'
      ? failure.message
      : '',
  }
}

export function oauthNodes(pkg: string, side: OAuthNodeSide): Omit<NodeDefinition, 'plugin'>[] {
  return [
    {
      type: 'login',
      label: 'Log In With',
      category: CATEGORY,
      description: 'Send the player to a provider\'s login page, e.g. google or facebook. The page is left: the graph starts again when the player is back, logged in. A guest keeps its account. With Link, the provider is added to the account that is logged in instead. Client only',
      kinds: LOGIC,
      settings: {
        provider: { type: 'string', label: 'Provider', default: 'google' },
        link: { type: 'bool', label: 'Link', default: false },
      },
      inputs: { run: exec },
      outputs: { then: exec },
      run: (_, context) => {
        const provider = String(context.values.provider ?? '').trim()
        if (!provider) {
          context.log('Log In With: no provider')
          return
        }
        side.loginWith?.(provider, context.values.link === true)
      },
    },
    {
      type: 'onFailed',
      label: 'On Login Failed',
      category: CATEGORY,
      description: 'When a login through a provider can\'t be started. Code says why (unavailable, failed), Message in words for the player. A login the player came back from without success is over before graphs run: read Login Error on start for it. Client only',
      kinds: LOGIC,
      // `<package>:<event>`, what the plugin context's triggerGraphEvent() fires
      trigger: `${pkg}:${FAILED_EVENT}`,
      inputs: {},
      outputs: {
        then: exec,
        ...FAILURE_OUTPUTS,
      },
      run: (_, context) => ({
        outputs: failureValues(context.event),
      }),
    },
    {
      type: 'error',
      label: 'Login Error',
      category: CATEGORY,
      description: 'The last login through a provider that didn\'t work since the page loaded, e.g. cancelled when the player backed out, or linked when that login belongs to another account. Client only',
      kinds: LOGIC,
      inputs: {},
      outputs: {
        failed: { type: 'bool', label: 'Failed' },
        ...FAILURE_OUTPUTS,
      },
      eval: () => {
        const failure = side.failure?.()
        return {
          failed: !!failure,
          ...failureValues(failure),
        }
      },
    },
  ]
}

/** Add the nodes through the plugin context's `registerNode`, which cores before 0.0.28 lack */
export function registerOAuthNodes(ctx: { package: string, registerNode?: Register }, side: OAuthNodeSide): void {
  if (typeof ctx.registerNode !== 'function')
    return
  for (const definition of oauthNodes(ctx.package, side))
    ctx.registerNode(definition)
}
