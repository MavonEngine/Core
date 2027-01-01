# @mavonengine/analytics

A [MavonEngine](https://mavonengine.com) plugin that tracks visits, pageviews and the game's own events, like Google Analytics or Umami, but cookieless and run by the game's own server. Events are kept in the game's database and shown on an **Analytics** page in the admin panel. Provider plugins such as [`@mavonengine/umami`](../umami) send them on to other services.

Documentation: [Cookieless game analytics](https://mavonengine.com/tooling/analytics)

```sh
npx @mavonengine/cli install @mavonengine/sqlite      # to keep events and see them in the admin panel
npx @mavonengine/cli install @mavonengine/analytics
```

Without a database plugin, events are kept in the server's memory until it restarts: enough to see the admin page and `stats()` while you build the game. Add one to keep them.

## What it does

- **Pageviews**, tracked by the client plugin when the game loads and whenever the page's path changes (`history.pushState`, back and forward), so single page games count too.
- **Custom events** from the game: `track('level_complete', { level: 3 })` in the browser, and `analytics(server)?.track('match_finished')` on the server.
- **Visitors and visits**, worked out on the server without cookies or anything stored in the browser (see [Privacy](#privacy-and-gdpr)).
- **Referrers, pages, browsers, systems, devices and countries**: countries come from the headers a CDN adds (Cloudflare, Vercel, CloudFront). Without a CDN there are none, as the plugin has no geo database.
- **Connected players**: the most players connected to the game server at once, per hour. Only the number is kept, in the plugin's own store: it isn't an event, so providers don't get it. Servers that share a database keep the highest of their counts, not the sum.
- **A dashboard** under `/admin/analytics/` with totals, a chart (click a total to see only that one) and the top pages, referrers, events and so on for the last 24 hours, 7, 30 or 90 days.
- **Providers**: every event also goes to the providers other plugins add, such as Umami. Those that call another service get their events in batches on the server's queue, so they are retried while the service is down and survive a restart.

## Privacy and GDPR

The plugin is built to count visits without tracking people:

- **No cookies, no ids in the browser.** The browser sends events without any identifier. The only thing ever stored in the browser is the player's answer when the game asks for consent (`setConsent()`), which is strictly necessary to respect it.
- **No addresses kept.** The server turns the address and user agent into a visitor id: `sha256(daily salt + host + address + user agent)`. The salt is random, changes every UTC day and the old one is deleted, so ids can't be followed from one day to the next nor turned back into an address. The address and user agent themselves are never stored. Of the user agent only the browser, system and device type are kept.
- **No personal data in URLs.** Page URLs keep their path and only the tracking parameters `utm_*` and `ref`, so tokens, emails or searches in a link don't end up in the analytics. Referrers keep only their origin, `https://news.example.com`.
- **Do Not Track and Global Privacy Control** are respected, in the browser and again on the server. Bots, crawlers and link previews are dropped.
- **Consent, when you want it:** with `requireConsent` nothing is sent until the game calls `setConsent(true)`, e.g. from its consent banner. Without, players can still opt out with `setConsent(false)`.
- **Retention:** events older than `retentionDays` (365) are deleted every hour.
- **Providers get the least they need.** Only providers that ask for it get the visitor's address and user agent, and the address anonymized (`203.0.113.0`) unless you set `ip`. Batches waiting on the queue never hold a full address, and batches that failed for good are deleted rather than kept among the failed jobs (`keepFailed`).

Because no personal data is stored and nothing is stored on the device, this setup is generally used without a consent banner, like Plausible or Umami. Whether that holds for your game is yours to check with whoever advises you on privacy: mention the analytics in your privacy policy, and turn on `requireConsent` when in doubt. Custom event data is yours to keep free of personal data: don't put player names, ids or emails in it. What reaches a provider such as Umami is kept as that provider's retention says.

The numbers are counted per day: a visitor's id changes every day, so one person who plays on three days counts as three visitors in a week's total. That is the price of not following anyone.

## In the game

The client plugin tracks pageviews by itself. Track the game's own events with `track()`:

```ts
import { setConsent, track } from '@mavonengine/analytics/client'

track('level_complete', { level: 3, seconds: 92 })

// From a consent banner, or a setting
setConsent(true)
```

| Function | |
| --- | --- |
| `track(name, data?)` | A custom event. `data` is flat: strings, numbers, booleans and null, up to 20 keys |
| `pageview(url?)` | A pageview of `url`, the current page by default. Only needed with `autoTrack` off |
| `setConsent(granted)` | The player's choice. Remembered in the browser |
| `consent()` | `granted`, `denied` or `unset` |
| `isTracking()` | Whether events are sent now |

Other client plugins have the same as `ctx.plugin('@mavonengine/analytics')`.

On the server:

```ts
import { analytics } from '@mavonengine/analytics/server'

analytics(server)?.track('match_finished', { mode: 'duel' })
const stats = await analytics(server)?.stats('7d')
```

### In logic graphs

The plugin adds an **Analytics** category to the logic graph editor (the plugin needs core 0.0.32 or newer):

| Node | |
| --- | --- |
| Track Event | Sends the event named by its Event input. Name up to 3 keys on the node to send the values wired to them; vectors go as `x,y,z`. Runs on the client and the server |
| Set Consent | The player's choice, e.g. from a cookie banner made in a graph. Does nothing on the server |
| Is Tracking | Whether events are sent now. False on the server |

## Options

Set them under the plugin in `mavonengine.json`. All are optional. The client plugin reads `path`, `requireConsent`, `respectDoNotTrack`, `autoTrack`, `trackingParams` and `flushMs`, the server the rest and `path`, `respectDoNotTrack` and `trackingParams` too.

```json
{
  "plugins": {
    "@mavonengine/analytics": {
      "options": {
        "requireConsent": false,
        "retentionDays": 365
      }
    }
  }
}
```

| Option | Default | |
| --- | --- | --- |
| `path` | `/api/analytics` | Where the browser sends events |
| `requireConsent` | `false` | Send nothing until the game calls `setConsent(true)` |
| `respectDoNotTrack` | `true` | Track nobody whose browser sends Do Not Track or Global Privacy Control |
| `autoTrack` | `true` | Track pageviews by itself |
| `trackingParams` | `utm_*`, `ref` | Query parameters page URLs keep |
| `store` | `true` | Keep events for the admin page and `stats()`: in the server's database, or in memory until it restarts without one |
| `memoryEvents` | `100000` | Without a database, how many events memory keeps before the oldest go |
| `retentionDays` | `365` | Delete kept events after this many days. `0` keeps them |
| `sessionMinutes` | `30` | A visit ends after this long without anything tracked |
| `ip` | `anonymized` | What providers that want the address get: `anonymized`, `full` (only providers that aren't queued) or `none` |
| `countryHeaders` | `true` | Read the country from CDN headers |
| `hostname` | the app URL's | The host name events are tracked under |
| `requestsPerMinute` | `120` | Requests one address may send per minute; more are dropped |
| `keepFailed` | `false` | Keep a provider's batch among the queue's failed jobs once it gave up |
| `flushMs` | `1000` in the browser, `2000` on the server | How long events wait to be sent together |

Visitors are told apart by `req.ip`. Behind a reverse proxy, set Express's `trust proxy` in the server's `onHttp()` so that is the player's address and not the proxy's.

## Providers

A provider is where events go. The plugin's own store is one, named `database`, or `memory` without a database plugin. Others come from provider plugins, which add theirs in `setup()`:

```ts
import type { AnalyticsProvider } from '@mavonengine/analytics/server'

const provider: AnalyticsProvider = {
  name: 'my-service',
  // Batches on the server's queue, retried while the service is down. Default true
  queued: true,
  tries: 5,
  batchSize: 50,
  // The visitor's anonymized address and user agent in event.client
  wantsClient: true,
  async collectBatch(events) {
    await fetch('https://my-service.example/batch', {
      method: 'POST',
      body: JSON.stringify(events)
    })
  },
  async collect(event) {
    await fetch('https://my-service.example/event', {
      method: 'POST',
      body: JSON.stringify(event)
    })
  },
}

export default {
  setup(ctx) {
    ctx.plugin('@mavonengine/analytics')?.useProvider(provider)
  },
}
```

Every provider gets the same `AnalyticsEvent`, already cleaned: `type` (`pageview` or `event`), `name`, `data`, `url`, `hostname`, `referrer`, `title`, `screen`, `language`, `browser`, `os`, `device`, `country`, `visitorId`, `sessionId`, `source` (`client` or `server`), `at`, and `client` for providers with `wantsClient`. Its `id` stays the same over retries.

A provider that throws is tried again later, after `backoffMs`, while it has `tries` left; it never holds up the other providers or the player. Providers that aren't queued (`queued: false`) are called right away, with no retries.

| Api | |
| --- | --- |
| `useProvider(provider)` | Send events to it too. One with the same name is replaced |
| `removeProvider(name)` | Stop sending to it |
| `providers` | The names events go to |
| `track(name, data?)` | An event of the server's |
| `stats(range?)` | The kept numbers for `24h`, `7d`, `30d` or `90d`. Undefined when nothing is kept |
