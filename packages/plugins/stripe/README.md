# @mavonengine/stripe

A [MavonEngine](https://mavonengine.com) plugin for subscriptions billed by [Stripe](https://stripe.com): players subscribe to a plan and are charged every period until they cancel. The players are the accounts of [`@mavonengine/auth`](../auth). Stripe takes the payments on its own pages, so no card ever reaches the game or its server.

```sh
npx @mavonengine/cli install @mavonengine/sqlite
npx @mavonengine/cli install @mavonengine/auth
npx @mavonengine/cli install @mavonengine/stripe
```

## What it does

- **Subscribing** at Stripe's [Checkout](https://docs.stripe.com/payments/checkout), with one call or one graph node. The player comes back to the game with the subscription active.
- **Recurring billing**: Stripe charges every period and tells the server with webhooks, whose signature the plugin checks. The game hears of every payment (`paid`), so it can hand out what a period brings, and of the ones that fail.
- **Managing**: Stripe's [customer portal](https://docs.stripe.com/customer-management) for payment methods, invoices and cancelling, or `cancel()` and `resume()` for a game with its own buttons.
- **Knowing who is subscribed**: on the server from the database, without asking Stripe, and in the browser, where a connected game is told the moment something changes.
- **Plans** by name: the game says `pro`, the options say which Stripe price that is. With optional free trials, once per account.
- **Logic graph nodes**: Subscribe, Manage Subscription, Is Subscribed and events, see [Logic graphs](#logic-graphs).

## Set it up

1. In [Stripe's dashboard](https://dashboard.stripe.com/products), make a product with a **recurring** price for each plan, and copy the price's id (`price_…`). Start in test mode.

2. Tell the plugin the plans, and the game where it is. Stripe sends players back to `appUrl`:

   ```json
   {
     "appUrl": "https://mygame.com",
     "plugins": {
       "@mavonengine/stripe": {
         "options": {
           "plans": {
             "pro": { "price": "price_1QxYz…", "name": "Pro" },
             "supporter": { "price": "price_1QaBc…", "name": "Supporter", "trialDays": 7 }
           }
         }
       }
     }
   }
   ```

3. Give the game server the keys in its environment, never in `mavonengine.json`: the options of a plugin with a client entry are built into the game's client, where every player can read them. With a `secretKey` in its options the plugin stays off, and the log says so.

   ```sh
   MAVONENGINE_STRIPE_SECRET_KEY=sk_test_…
   MAVONENGINE_STRIPE_WEBHOOK_SECRET=whsec_…
   ```

   `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are read too. A [restricted key](https://docs.stripe.com/keys#limit-access) (`rk_…`) works when it may write Customers, Checkout Sessions, Customer portal sessions and Subscriptions, and read Prices.

4. Add a [webhook endpoint](https://dashboard.stripe.com/webhooks) for `https://mygame.com/api/stripe/webhook` with these events, and copy its signing secret (`whsec_…`) into the environment:

   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.paid`, `invoice.payment_failed`

   In development, the [Stripe CLI](https://docs.stripe.com/stripe-cli) forwards them and prints the secret to use:

   ```sh
   stripe listen --forward-to localhost:8050/api/stripe/webhook
   ```

5. For `manage()`, switch the [customer portal](https://dashboard.stripe.com/settings/billing/portal) on in Stripe's dashboard and choose what players may do there.

The server's log says at startup what is missing. Without the webhook, a player who subscribes still gets the subscription when they come back from Checkout, but the server never hears of renewals, failed payments or cancellations made at Stripe.

## In your game

In the browser:

```ts
import { completeCheckout, isSubscribed, manage, onChange, plans, StripeError, subscribe } from '@mavonengine/stripe/client'

// When the page starts: is the browser just back from Stripe?
const back = await completeCheckout()
if (back?.result === 'success')
  showThanks()

// A button per plan the server has
for (const plan of await plans()) {
  addButton(`${plan.name}: ${plan.amount! / 100} ${plan.currency} per ${plan.interval}`, async () => {
    try {
      await subscribe(plan.id) // The browser leaves for Stripe
    }
    catch (err) {
      if (err instanceof StripeError)
        showError(err.message) // "You are subscribed already", …
    }
  })
}

// Unlock what a plan brings, now and whenever that changes
onChange(() => setProFeatures(isSubscribed('pro')))
addButton('Manage my subscription', () => manage())
```

- `subscribe(plan?, { returnTo? })` sends the browser to Checkout. It comes back to the page it left, or to the path `returnTo` names. Call it from a click, for a player who is logged in. Without a plan, the only one the server has.
- `completeCheckout()` resolves with `{ result, subscriptions }` once the browser is back: `result` is `success` from a Checkout that was paid, `cancelled` from one the player left, and `portal` from the customer portal. It resolves with `undefined` on a page Stripe didn't open, so it can run on every start. After `success` the server has asked Stripe for the Checkout, so the subscription is there whether or not the webhook came yet.
- `isSubscribed(plan?)` and `current()` answer from what the server said so far, without asking: the plugin asks when the game loads logged in, when the account changes, and is told over the game's connection when a subscription changes. `subscriptions()` asks again. `onChange(listener)` is told of every change, and so is the game: `game.on(SUBSCRIPTIONS_CHANGE_EVENT, subscriptions => …)`, the event `stripe:change`.
- `manage({ returnTo? })` sends the browser to the customer portal. `cancel(plan?)` ends the subscription when the period that is paid for runs out, `resume(plan?)` takes that back.
- `plans()` lists the plans with what Stripe says a period costs: `amount` in the currency's smallest unit (499 for $4.99), `currency`, `interval` and `intervalCount`.
- `checkoutUrl()` and `portalUrl()` resolve with Stripe's page instead of going there.

Everything rejects with a `StripeError`, whose `message` is for the player and whose `code` says why:

| `code` | |
| --- | --- |
| `notLoggedIn` | No session. Log in first |
| `guest` | Guest accounts can't subscribe unless `guests` is on |
| `alreadySubscribed` | The account has a subscription |
| `notSubscribed`, `noCustomer` | Nothing to cancel or to manage |
| `unknownPlan` | The server has no such plan |
| `tooMany` | More than 10 trips to Stripe started within a minute |
| `stripe` | Stripe turned the request down. The server's log says why |
| `unavailable` | The server lacks its secret key, a database, accounts, or `appUrl` in production |

A subscription has `id`, `plan`, `status` (Stripe's: `active`, `trialing`, `past_due`, `canceled`, …), `active`, `cancelAtPeriodEnd` and `currentPeriodEnd`, the ISO time it renews or ends.

On the server:

```ts
import { stripe } from '@mavonengine/stripe/server'

const billing = stripe(server)! // or ctx.plugin('@mavonengine/stripe') in a plugin

billing.on((event) => {
  // The first payment and every renewal
  if (event.type === 'paid' && event.subscription.plan === 'pro')
    giveGems(event.account, 500)
  if (event.type === 'ended')
    removeProFeatures(event.account)
})

if (await billing.isSubscribed(player.identity.id, 'pro'))
  openVipRoom(player)
```

- `isSubscribed(account, plan?)`, `subscription(account, plan?)` and `subscriptions(account)` read the database. `has(account, plan?)` answers without waiting for players who are in the game, e.g. in a tick.
- `on(listener)` is told `started`, `ended` and `updated` for what happens to a subscription, `paid` for every payment Stripe took and `paymentFailed` for one that didn't go through, each with the `account` and the `subscription`, the payments with the `invoice`'s amount.
- `cancel(account, { plan?, now? })` and `resume(account, { plan? })` do what the player's buttons do. With `now` the subscription ends at once, without a refund.
- `sync(account)` asks Stripe for the account's subscriptions and keeps what it says. `forget(account)` deletes what the server keeps of an account; cancel first, since Stripe goes on billing.

Decide what a subscription unlocks on the server: what the browser knows is for showing, and a player can change it.

## Logic graphs

The plugin adds these nodes under Subscriptions in the editor. They need `@mavonengine/core` 0.0.28, the events 0.0.32.

| Node | |
| --- | --- |
| Subscribe | Sends the player to Checkout for the Plan set on it. The page is left, so the graph starts again when the player is back. Client only |
| Manage Subscription | Sends the player to the customer portal. Client only |
| Is Subscribed | Whether a Player has an active subscription, to the Plan set on it or to any, which Plan it is, and whether it is Ending. In the browser of the player itself; on the server of players who are connected |
| On Subscription Started, Ended, Updated | What happened to a subscription, with the Player, the Plan and Stripe's Status. In the browser for the player itself while the game is connected, on the server for every player |
| On Subscription Paid, Payment Failed | Every payment Stripe took, the first and each renewal, and the ones that failed. Server only |
| On Checkout Failed | Subscribe or Manage Subscription couldn't send the player to Stripe, with a Code and a Message for the player. Client only |

## Options

| Option | Default | |
| --- | --- | --- |
| `plans` | none | The plans by id: `"pro": "price_…"`, or `"pro": { "price": "price_…", "name": "Pro", "trialDays": 7 }`. `false` turns one off |
| `path` | `/api/stripe` | Where the routes are. It is part of the webhook endpoint registered with Stripe |
| `guests` | `false` | Let guest accounts subscribe. A guest that loses its session can't get back to what it pays for |
| `multiple` | `false` | Let an account subscribe to more than one plan at once. Off, an account has one subscription |
| `allowPastDue` | `false` | Count a subscription whose payment failed as active while Stripe still tries to take it |
| `promotionCodes` | `false` | Let players enter a promotion code at Checkout |
| `automaticTax` | `false` | Have [Stripe Tax](https://docs.stripe.com/tax) work out the tax at Checkout |
| `apiVersion` | The Stripe account's | The `Stripe-Version` to ask with |
| `apiUrl` | `https://api.stripe.com` | Another address for Stripe's API, e.g. [stripe-mock](https://github.com/stripe/stripe-mock) on localhost in tests |

A plan's `trialDays` are given to an account's first subscription only, so cancelling and subscribing again isn't free for ever.

## How it works

1. `subscribe()` posts to `<path>/checkout` with the player's session. The server makes the account a Stripe customer the first time, starts a Checkout for the plan's price and answers with its page.
2. Stripe sends the browser back with `?stripe=success&stripe_session=cs_…`. `completeCheckout()` posts that id to `<path>/checkout/complete`; the server asks Stripe for the Checkout, takes it only when it was started for the same account, and keeps its subscription.
3. From then on Stripe charges every period and posts to `<path>/webhook`. The server takes an event only with a valid signature that is at most five minutes old, handles each once however often Stripe sends it, and asks Stripe for the subscription rather than trusting the order events arrive in.
4. What Stripe said last is kept in the database, in the tables `stripe_customers` and `stripe_subscriptions`. Stripe is where subscriptions live: this is a copy to answer from.

The player only ever comes back to a path on the game's own site, whatever `returnTo` asks for. The pages of the game and the game server must be on the same origin, as they are when the game server serves the client.

The plugin talks to Stripe's API over `fetch`, without Stripe's SDK, and reads subscriptions as both the API versions before and since `2025-03-31` send them.

## Routes

All but `plans` and `webhook` need the session of the account, `Authorization: Bearer <token>`.

| Route | |
| --- | --- |
| `GET /api/stripe/plans` | `{ plans }`, each with `id`, `name` and its price |
| `GET /api/stripe/subscriptions` | `{ subscriptions }` of the account, the newest first |
| `POST /api/stripe/checkout` | `{ plan?, returnTo? }` → `{ url }`, the Checkout page. 403 for a guest, 404 for an unknown plan, 409 for an account that is subscribed, 429 after 10 in a minute |
| `POST /api/stripe/checkout/complete` | `{ session }` → `{ subscriptions }`. 404 for a Checkout that isn't the account's |
| `POST /api/stripe/portal` | `{ returnTo? }` → `{ url }`, the customer portal. 404 for an account that never went to pay |
| `POST /api/stripe/cancel`, `POST /api/stripe/resume` | `{ plan? }` → `{ subscriptions }`. 404 without a subscription |
| `POST /api/stripe/webhook` | For Stripe. 400 for a wrong signature, 503 without a signing secret, 500 when it couldn't be handled, so Stripe sends it again |

A game that mounts a JSON body parser on the whole app (`app.use(express.json())`) in `onHttp` must leave the webhook's path out of it: the signature is over the body exactly as Stripe sent it.
