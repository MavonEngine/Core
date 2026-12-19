import type { NodeDefinition, PortSpec } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { OrderInfo, SubscriptionInfo } from './protocol'
import { activeSubscription, boughtCount } from './protocol'

/*
 * Logic graph nodes for subscriptions: actions that send the player to Stripe, a value to branch on, and events for
 * what happens to a subscription. Registered on both sides, so the editor knows them and a graph loads anywhere.
 *
 * A player is an account id. In the browser there is only the player itself, so the Player inputs are ignored there.
 * On the server a graph says which player it means: an event's Player output, or an id the game gave it.
 */

/** The plugin's graph events, fired with the plugin context's `triggerGraphEvent()` */
export const GRAPH_EVENTS = {
  started: {
    label: 'On Subscription Started',
    description: 'When a player\'s subscription became active: it was paid for the first time, or its trial began',
  },
  ended: {
    label: 'On Subscription Ended',
    description: 'When a player\'s subscription stopped being active: it was cancelled and its period ran out, or its payments kept failing',
  },
  updated: {
    label: 'On Subscription Updated',
    description: 'When an active subscription changed: it renewed, moved to another plan, or was set to end or to go on',
  },
  paid: {
    label: 'On Subscription Paid',
    description: 'When Stripe took a payment for a subscription: the first one and every renewal. E.g. to hand out what a period brings. Server only',
  },
  paymentFailed: {
    label: 'On Subscription Payment Failed',
    description: 'When a payment for a subscription didn\'t go through. Stripe tries again, and mails the player if it is set to. Server only',
  },
} as const

export type GraphEvent = keyof typeof GRAPH_EVENTS

/** The plugin's graph event for a trip to Stripe that couldn't be started */
export const FAILED_EVENT = 'failed'

/** What the side registering the nodes does for them */
export interface StripeNodeSide {
  /** Leave for Stripe's Checkout. One that can't be started is the side's to report, as On Checkout Failed. Unset on the server */
  subscribe?(plan: string): void
  /** Leave for Stripe's customer portal. Unset on the server */
  manage?(): void
  /** The subscriptions of `player`, as far as this side knows: on the server, of players who are connected */
  subscriptions(player: string): readonly SubscriptionInfo[]
  /** Leave for Stripe's Checkout to buy a product. Unset on the server */
  buy?(product: string, quantity: number): void
  /** What `player` bought, as far as this side knows: on the server, of players who are connected */
  orders(player: string): readonly OrderInfo[]
}

type Node = Omit<NodeDefinition, 'plugin'>
type Register = (definition: Node) => string

const LOGIC: NodeDefinition['kinds'] = ['logic']
const CATEGORY = 'Subscriptions'
const exec: PortSpec = { type: 'exec', label: '' }
const player: PortSpec = { type: 'string', label: 'Player', default: '' }

function text(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : ''
}

/** What an event tells the graphs */
export function eventValues(event: { player?: unknown, plan?: unknown, status?: unknown } | undefined): Record<string, GraphValue> {
  return {
    player: text(event?.player),
    plan: text(event?.plan),
    status: text(event?.status),
  }
}

/** The plugin's graph events for orders */
export const ORDER_GRAPH_EVENTS = {
  purchased: {
    label: 'On Purchased',
    description: 'When a player bought a product and it is paid. E.g. to hand out what it is. On the server for every player, in the browser for the player itself while the game is connected',
  },
  refunded: {
    label: 'On Refunded',
    description: 'When a purchase was paid back in full, e.g. to take back what it brought',
  },
} as const

/** What an order's event tells the graphs */
export function orderValues(event: { player?: unknown, product?: unknown, quantity?: unknown } | undefined): Record<string, GraphValue> {
  return {
    player: text(event?.player),
    product: text(event?.product),
    quantity: Math.max(0, Math.floor(Number(event?.quantity)) || 0),
  }
}

export function failureValues(failure: { code?: unknown, message?: unknown } | undefined): Record<string, GraphValue> {
  return {
    code: text(failure?.code),
    message: text(failure?.message),
  }
}

export function stripeNodes(pkg: string, side: StripeNodeSide): Node[] {
  const events = (Object.keys(GRAPH_EVENTS) as GraphEvent[]).map((event): Node => ({
    type: `on.${event}`,
    label: GRAPH_EVENTS[event].label,
    category: CATEGORY,
    description: `${GRAPH_EVENTS[event].description}. Plan is the plan's id from the plugin's options`,
    kinds: LOGIC,
    // `<package>:<event>`, what the plugin context's triggerGraphEvent() fires
    trigger: `${pkg}:${event}`,
    inputs: {},
    outputs: {
      then: exec,
      player: { type: 'string', label: 'Player' },
      plan: { type: 'string', label: 'Plan' },
      status: { type: 'string', label: 'Status' },
    },
    run: (_, context) => ({
      outputs: eventValues(context.event),
    }),
  }))

  const orderEvents = (Object.keys(ORDER_GRAPH_EVENTS) as (keyof typeof ORDER_GRAPH_EVENTS)[]).map((event): Node => ({
    type: `on.${event}`,
    label: ORDER_GRAPH_EVENTS[event].label,
    category: CATEGORY,
    description: `${ORDER_GRAPH_EVENTS[event].description}. Product is the product's id`,
    kinds: LOGIC,
    trigger: `${pkg}:${event}`,
    inputs: {},
    outputs: {
      then: exec,
      player: { type: 'string', label: 'Player' },
      product: { type: 'string', label: 'Product' },
      quantity: { type: 'int', label: 'Quantity' },
    },
    run: (_, context) => ({
      outputs: orderValues(context.event),
    }),
  }))

  return [
    ...events,
    ...orderEvents,
    {
      type: 'buy',
      label: 'Buy',
      category: CATEGORY,
      description: 'Send the player to Stripe\'s Checkout to buy a product once. The page is left: the graph starts again when the player is back. Client only',
      kinds: LOGIC,
      settings: {
        product: { type: 'string', label: 'Product', default: '' },
        quantity: { type: 'int', label: 'Quantity', default: 1 },
      },
      inputs: { run: exec },
      outputs: { then: exec },
      run: (_, context) => {
        const product = text(context.values.product)
        if (!product) {
          context.log('Buy: no product')
          return
        }
        side.buy?.(product, Math.max(1, Math.floor(Number(context.values.quantity)) || 1))
      },
    },
    {
      type: 'has',
      label: 'Has Bought',
      category: CATEGORY,
      description: 'Whether a player bought the Product set here, and how many of it. A purchase that was refunded doesn\'t count. On the server only known of players who are connected',
      kinds: LOGIC,
      settings: {
        product: { type: 'string', label: 'Product', default: '' },
      },
      inputs: { player },
      outputs: {
        bought: { type: 'bool', label: 'Bought' },
        count: { type: 'int', label: 'Count' },
      },
      eval: (inputs, context) => {
        const count = boughtCount(side.orders(text(inputs.player)), text(context.values.product))
        return { bought: count > 0, count }
      },
    },
    {
      type: 'subscribe',
      label: 'Subscribe',
      category: CATEGORY,
      description: 'Send the player to Stripe\'s Checkout to subscribe to a plan. The page is left: the graph starts again when the player is back. Without a Plan, the only plan the server has. Client only',
      kinds: LOGIC,
      settings: {
        plan: { type: 'string', label: 'Plan', default: '' },
      },
      inputs: { run: exec },
      outputs: { then: exec },
      run: (_, context) => {
        side.subscribe?.(text(context.values.plan))
      },
    },
    {
      type: 'manage',
      label: 'Manage Subscription',
      category: CATEGORY,
      description: 'Send the player to Stripe\'s customer portal, to change how they pay, see their invoices or cancel. The page is left. Client only',
      kinds: LOGIC,
      inputs: { run: exec },
      outputs: { then: exec },
      run: () => {
        side.manage?.()
      },
    },
    {
      type: 'is',
      label: 'Is Subscribed',
      category: CATEGORY,
      description: 'Whether a player has an active subscription, to the Plan set here or to any without one. Ending says it is cancelled and runs out with the period that is paid for. On the server only known of players who are connected',
      kinds: LOGIC,
      settings: {
        plan: { type: 'string', label: 'Plan', default: '' },
      },
      inputs: { player },
      outputs: {
        subscribed: { type: 'bool', label: 'Subscribed' },
        plan: { type: 'string', label: 'Plan' },
        ending: { type: 'bool', label: 'Ending' },
      },
      eval: (inputs, context) => {
        const subscription = activeSubscription(side.subscriptions(text(inputs.player)), text(context.values.plan) || undefined)
        return {
          subscribed: !!subscription,
          plan: subscription?.plan ?? '',
          ending: subscription?.cancelAtPeriodEnd === true,
        }
      },
    },
    {
      type: 'onFailed',
      label: 'On Checkout Failed',
      category: CATEGORY,
      description: 'When Subscribe, Buy or Manage Subscription couldn\'t send the player to Stripe. Code says why (notLoggedIn, guest, alreadySubscribed, unavailable, …), Message in words for the player. Client only',
      kinds: LOGIC,
      trigger: `${pkg}:${FAILED_EVENT}`,
      inputs: {},
      outputs: {
        then: exec,
        code: { type: 'string', label: 'Code' },
        message: { type: 'string', label: 'Message' },
      },
      run: (_, context) => ({
        outputs: failureValues(context.event),
      }),
    },
  ]
}

/** Add the nodes through the plugin context's `registerNode`, which cores before 0.0.28 lack */
export function registerStripeNodes(ctx: { package: string, registerNode?: Register }, side: StripeNodeSide): void {
  if (typeof ctx.registerNode !== 'function')
    return
  for (const definition of stripeNodes(ctx.package, side))
    ctx.registerNode(definition)
}
