# @mavonengine/umami

A [MavonEngine](https://mavonengine.com) plugin that sends the game's analytics to [Umami](https://umami.is), self-hosted or Umami Cloud. It is a provider for [`@mavonengine/analytics`](../analytics), which tracks the visits, pageviews and events and does the privacy work: this plugin only hands them on.

Documentation: [Game analytics with Umami](https://mavonengine.com/tooling/analytics)

```sh
npx @mavonengine/cli install @mavonengine/analytics
npx @mavonengine/cli install @mavonengine/umami
```

Then add the game as a website in Umami and give the plugin its id:

```json
{
  "plugins": {
    "@mavonengine/umami": {
      "options": {
        "url": "https://umami.example.com",
        "websiteId": "5f3a8c1e-1234-4abc-9def-0123456789ab"
      }
    }
  }
}
```

Leave `url` out for Umami Cloud. Umami Cloud takes no batches (its gateway answers `/api/batch` with `400 Missing website ID`), so there every event is its own request to `/api/send`, whatever `batch` says.

Or set them in the game server's environment, which overrides `mavonengine.json`, e.g. to use another website for staging or to keep the id out of the repository:

```sh
MAVONENGINE_UMAMI_URL=https://umami.example.com
MAVONENGINE_UMAMI_WEBSITE_ID=5f3a8c1e-1234-4abc-9def-0123456789ab
```

## How it works

The game's page never loads Umami's script. The browser sends its events to the game server, as with any provider, and the server sends them to Umami's `/api/batch` in batches of up to 50, or one by one to `/api/send` for Umami Cloud and with `batch` off. They wait on the server's queue: while Umami can't be reached they are tried again (5 times, after 10 seconds, a minute, then 5 minutes), also after a restart when the queue is in the database.

What Umami gets for each event:

- the page's path with only `utm_*` and `ref`, the referrer's origin, title, screen, language, and a custom event's name and data
- `id`: the analytics plugin's visitor id, which changes every day, so Umami tells visitors apart the same way
- `ip`: the visitor's address **anonymized** (`203.0.113.0`), enough for Umami's country lookup. Set the analytics plugin's `ip` option to `none` to send none
- `userAgent`: the visitor's, for Umami's browser and device stats and its bot filter
- `timestamp`: when it happened, so a retry doesn't move it

Events the game server tracks itself (`analytics(server).track()`) go to Umami with the id `server`.

Umami keeps what it gets as long as its own settings say: the analytics plugin's `retentionDays` only covers the game's own database. If you don't want the game's database to keep events too, turn the analytics plugin's `store` off.

## Options

| Option | Default | |
| --- | --- | --- |
| `url` | `https://gateway.umami.is` (Umami Cloud) | The Umami to send to. `MAVONENGINE_UMAMI_URL` overrides it |
| `websiteId` | | The website's id from Umami's settings. `MAVONENGINE_UMAMI_WEBSITE_ID` overrides it. Without it nothing is sent and the log says so |
| `batch` | `true`, and always `false` for Umami Cloud | Send batches to `/api/batch`. Turn it off for an Umami too old to have it: one request per event to `/api/send`. Umami Cloud's gateway refuses batches, so it never gets them |
| `timeoutMs` | `10000` | Give up on a request after this long; it is tried again later |

A batch Umami answers with an error status is tried again whole. One Umami took but refused some events of is not, so nothing is counted twice; the log says how many were refused.
