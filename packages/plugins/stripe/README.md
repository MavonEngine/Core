# @mavonengine/stripe

A [MavonEngine](https://mavonengine.com) plugin for payments by [Stripe](https://stripe.com): players subscribe to a plan and are charged every period until they cancel, and buy products once, like a pack of gems or an unlock. The players are the accounts of [`@mavonengine/auth`](../auth). Stripe takes the payments on its own pages, so no card ever reaches the game or its server.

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
- **One-off purchases**: `buy('gems-500')` sends the player to the same Checkout to pay once. The server keeps the order and tells the game `purchased`, once per payment, so it can hand out what was bought. A product is bought again and again, or once per account. See [Buying once](#buying-once).
- **Plans made from the game's side**: a plan is a product in Stripe with a recurring price. Make one in the admin panel or with `createPlan()`, and players can subscribe to it right away. Or name prices you made in Stripe's dashboard in the options.
- **An admin panel page**: every subscription with its account, the payments as Stripe has them, and the plans, see [Admin panel](#admin-panel).
- **Stripe's SDK** for everything else: the plugin hands the game the [`stripe`](https://www.npmjs.com/package/stripe) client it is set up with.
- **Logic graph nodes**: Subscribe, Manage Subscription, Is Subscribed and events, see [Logic graphs](#logic-graphs).

## Set it up

1. Give the game server the keys of your Stripe account (step 3), start it, and make the plans under Stripe → Plans in its [admin panel](#admin-panel). Then step 2 needs no `plans`. Or make a product with a **recurring** price for each plan in [Stripe's dashboard](https://dashboard.stripe.com/products) and copy the price's id (`price_…`) into the options. Start in test mode.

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

   `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are read too. A [restricted key](https://docs.stripe.com/keys#limit-access) (`rk_…`) works when it may write Customers, Checkout Sessions, Customer portal sessions and Subscriptions, and read Prices and Invoices. Making plans needs it to write Prices and Products too.

4. Add a [webhook endpoint](https://dashboard.stripe.com/webhooks) for `https://mygame.com/api/stripe/webhook` with these events, and copy its signing secret (`whsec_…`) into the environment:

   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.paid`, `invoice.payment_failed`
   - `charge.refunded`, for purchases that are paid back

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
- `completeCheckout()` resolves with `{ result, subscriptions, orders }` once the browser is back: `result` is `success` from a Checkout that was paid, `cancelled` from one the player left, and `portal` from the customer portal. It resolves with `undefined` on a page Stripe didn't open, so it can run on every start. After `success` the server has asked Stripe for the Checkout, so the subscription is there whether or not the webhook came yet.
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
- `createPlan({ id, name, amount, currency, interval?, intervalCount?, trialDays? })` makes a product in Stripe with a recurring price, `amount` in the currency's smallest unit. Players can subscribe to the plan by its `id` from then on. `archivePlan(id)` takes it off sale: who is subscribed stays so. `plans()` lists them, `refreshPlans()` reads them from Stripe again, which the server does every 10 minutes.
- `client` is Stripe's SDK, set up with the server's secret key, for whatever the plugin has no call for: `await billing.client!.coupons.create({ percent_off: 20, duration: 'once' })`, `billing.client!.invoices.list({ customer })`. It does whatever the key may in your Stripe account, so never pass it what a player sent unchecked.
- `sync(account)` asks Stripe for the account's subscriptions and keeps what it says. `forget(account)` deletes what the server keeps of an account; cancel first, since Stripe goes on billing.

Decide what a subscription unlocks on the server: what the browser knows is for showing, and a player can change it.

### Buying once

Products are what players pay for once. Make them under Stripe → Products in the admin panel, with `createProduct()`, or name one-time prices of Stripe's dashboard in the plugin's options:

```json
{
  "products": {
    "gems-500": { "price": "price_…", "name": "500 gems" },
    "gold-skin": { "price": "price_…", "name": "Gold skin", "once": true }
  }
}
```

A product is bought again and again, like gems. With `once` an account buys it a single time, like an unlock: the server turns a second Checkout down with `alreadyBought`.

In the browser:

```ts
import { buy, completeCheckout, hasBought, products } from '@mavonengine/stripe/client'

const back = await completeCheckout()
if (back?.order)
  showToast(`Thanks for buying ${back.order.product}!`)

buyButton.onclick = () => buy('gems-500', { quantity: 2 }).catch(err => showToast(err.message))
skinButton.hidden = hasBought('gold-skin')
```

- `buy(product, { quantity?, returnTo? })` sends the browser to Checkout, `quantity` 1 to 99. `products()` lists what there is with its `amount` and `currency`.
- `hasBought(product)`, `bought(product)` (how many) and `currentOrders()` answer from what the server said so far. `orders()` asks again, `onOrders(listener)` and `game.on(ORDERS_CHANGE_EVENT, orders => …)` are told of every change.
- An order has `id`, `product`, `quantity`, `amount`, `currency`, `status` (`paid` or `refunded`) and `createdAt`.

On the server, hand out what was bought when the plugin says it is paid:

```ts
billing.on((event) => {
  if (event.type === 'purchased' && event.order.product === 'gems-500')
    giveGems(event.account, 500 * event.order.quantity)
  if (event.type === 'refunded')
    takeBack(event.account, event.order)
})

if (await billing.hasBought(account, 'gold-skin'))
  wearGoldSkin(player)
```

- `purchased` is told once per order, whether the player came back from Checkout or only the webhook did, and also for a player who isn't in the game. `refunded` is told when a payment was paid back in full, which is done in Stripe's dashboard; then the order no longer counts as bought.
- `hasBought(account, product)`, `boughtCount(account, product)` and `orders(account)` read the database. `owns(account, product)` answers without waiting for players who are in the game.
- `createProduct({ id, name, amount, currency, once? })` makes a product in Stripe with a one-time price, `archiveProduct(id)` takes it off sale, `products()` lists them.
- The server only keeps orders of Checkouts it started. One the game makes itself with `client.checkout.sessions.create()` is the game's to handle.
- Orders are only kept in the server's database (`stripe_orders`): `forget(account)` deletes them too.

## Admin panel

The plugin adds Stripe to the game server's admin panel, at `/admin/stripe/`, behind the panel's login:

| Page | |
| --- | --- |
| Stripe | Every subscription with its account, plan, status and when it renews or ends, from the server's database. Buttons cancel one at the end of its period and take that back. Shows what the setup lacks, and whether the key is of test mode |
| Orders | What players bought once, from the server's database: the account, the product, how many, what was paid and whether it was refunded, with a link to the payment in Stripe, where a refund is made |
| Payments | The invoices of the Stripe account as Stripe has them right now, the newest first: every first payment, renewal and failed payment, with the game's account, the amount and a link to the invoice |
| Plans | The plans players can subscribe to, with what they cost. A form makes a new one, as a product in Stripe with a recurring price, and a button takes one off sale |
| Products | What players buy once, with the price and whether an account buys it once. A form makes a new one, as a product in Stripe with a one-time price, and a button takes one off sale |

Everything links to its page in Stripe's dashboard, where refunds, coupons and the rest are done.

A plan made here lives in Stripe: its price carries the plan's id as the metadata `mavonengine_plan`, which is how every server with the same Stripe account finds it. A plan of the same id in the options wins. Products work the same, with the metadata `mavonengine_product`.

## Logic graphs

The plugin adds these nodes under Subscriptions in the editor. They need `@mavonengine/core` 0.0.28, the events 0.0.32.

| Node | |
| --- | --- |
| Subscribe | Sends the player to Checkout for the Plan set on it. The page is left, so the graph starts again when the player is back. Client only |
| Manage Subscription | Sends the player to the customer portal. Client only |
| Is Subscribed | Whether a Player has an active subscription, to the Plan set on it or to any, which Plan it is, and whether it is Ending. In the browser of the player itself; on the server of players who are connected |
| On Subscription Started, Ended, Updated | What happened to a subscription, with the Player, the Plan and Stripe's Status. In the browser for the player itself while the game is connected, on the server for every player |
| On Subscription Paid, Payment Failed | Every payment Stripe took, the first and each renewal, and the ones that failed. Server only |
| Buy | Sends the player to Checkout to buy the Product set on it, Quantity times. Client only |
| Has Bought | Whether a Player bought the Product set on it, and the Count. A refunded purchase doesn't count |
| On Purchased, On Refunded | A purchase that is paid, or paid back in full, with the Player, the Product and the Quantity. On the server for every player |
| On Checkout Failed | Subscribe, Buy or Manage Subscription couldn't send the player to Stripe, with a Code and a Message for the player. Client only |

## Options

| Option | Default | |
| --- | --- | --- |
| `plans` | none | Plans next to those made in the admin panel, by id: `"pro": "price_…"`, or `"pro": { "price": "price_…", "name": "Pro", "trialDays": 7 }`. `false` turns one off |
| `products` | none | What players buy once, next to those made in the admin panel, by id: `"gems-500": "price_…"`, or `"gold-skin": { "price": "price_…", "name": "Gold skin", "once": true }`. `false` turns one off |
| `path` | `/api/stripe` | Where the routes are. It is part of the webhook endpoint registered with Stripe |
| `guests` | `false` | Let guest accounts subscribe. A guest that loses its session can't get back to what it pays for |
| `multiple` | `false` | Let an account subscribe to more than one plan at once. Off, an account has one subscription |
| `allowPastDue` | `false` | Count a subscription whose payment failed as active while Stripe still tries to take it |
| `promotionCodes` | `false` | Let players enter a promotion code at Checkout |
| `automaticTax` | `false` | Have [Stripe Tax](https://docs.stripe.com/tax) work out the tax at Checkout |
| `apiVersion` | The SDK's | The [API version](https://docs.stripe.com/api/versioning) to ask Stripe with |
| `apiUrl` | `https://api.stripe.com` | Another address for Stripe's API, e.g. [stripe-mock](https://github.com/stripe/stripe-mock) on localhost in tests |

A plan's `trialDays` are given to an account's first subscription only, so cancelling and subscribing again isn't free for ever.

## How it works

1. `subscribe()` posts to `<path>/checkout` with the player's session. The server makes the account a Stripe customer the first time, starts a Checkout for the plan's price and answers with its page.
2. Stripe sends the browser back with `?stripe=success&stripe_session=cs_…`. `completeCheckout()` posts that id to `<path>/checkout/complete`; the server asks Stripe for the Checkout, takes it only when it was started for the same account, and keeps its subscription.
3. From then on Stripe charges every period and posts to `<path>/webhook`. The server takes an event only with a valid signature that is at most five minutes old, handles each once however often Stripe sends it, and asks Stripe for the subscription rather than trusting the order events arrive in.
4. What Stripe said last is kept in the database, in the tables `stripe_customers` and `stripe_subscriptions`. Stripe is where subscriptions live: this is a copy to answer from.

The player only ever comes back to a path on the game's own site, whatever `returnTo` asks for. The pages of the game and the game server must be on the same origin, as they are when the game server serves the client.

The plugin talks to Stripe through Stripe's own SDK, [`stripe`](https://www.npmjs.com/package/stripe), which only the game server loads: nothing of it is in the game's client. Webhooks come in the API version of the endpoint, so subscriptions are read as both the versions before and since `2025-03-31` send them.

## Routes

All but `plans`, `products` and `webhook` need the session of the account, `Authorization: Bearer <token>`.

| Route | |
| --- | --- |
| `GET /api/stripe/plans` | `{ plans }`, each with `id`, `name` and its price |
| `GET /api/stripe/subscriptions` | `{ subscriptions }` of the account, the newest first |
| `POST /api/stripe/checkout` | `{ plan?, returnTo? }` → `{ url }`, the Checkout page. 403 for a guest, 404 for an unknown plan, 409 for an account that is subscribed, 429 after 10 in a minute |
| `GET /api/stripe/products` | `{ products }`, each with `id`, `name`, its price and `once` |
| `GET /api/stripe/orders` | `{ orders }` of the account, the newest first |
| `GET /api/stripe/me` | `{ subscriptions, orders }` of the account |
| `POST /api/stripe/buy` | `{ product, quantity?, returnTo? }` → `{ url }`, the Checkout page. 403 for a guest, 404 for an unknown product, 409 for one the account has that is bought once |
| `POST /api/stripe/checkout/complete` | `{ session }` → `{ subscriptions, orders, order? }`. 404 for a Checkout that isn't the account's |
| `POST /api/stripe/portal` | `{ returnTo? }` → `{ url }`, the customer portal. 404 for an account that never went to pay |
| `POST /api/stripe/cancel`, `POST /api/stripe/resume` | `{ plan? }` → `{ subscriptions }`. 404 without a subscription |
| `POST /api/stripe/webhook` | For Stripe. 400 for a wrong signature, 503 without a signing secret, 500 when it couldn't be handled, so Stripe sends it again |

A game that mounts a JSON body parser on the whole app (`app.use(express.json())`) in `onHttp` must leave the webhook's path out of it: the signature is over the body exactly as Stripe sent it.
