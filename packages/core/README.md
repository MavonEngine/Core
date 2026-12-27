# MavonEngine — Three.js Game Engine for Browser Games

MavonEngine is an open-source [Three.js game engine](https://mavonengine.com) built for single player or real-time multiplayer. It combines
rendering, physics, networking, animation, and debugging into a single cohesive TypeScript package
— so you're not assembling a stack, you're building a game.

> **Early WIP** — things will change. For documentation visit [mavonengine.com](https://mavonengine.com).

## Get Started
```bash
npx @mavonengine/cli create my-game
```

This downloads the multiplayer template, installs it, starts the game server and opens the game in
your browser, with a live dashboard of the server in the terminal.

Everything runs on one port: the game server serves the client (with hot reload in dev) and the
game socket next to its own API.

| URL | Description |
| --- | --- |
| http://localhost:8050/ | Client game |
| http://localhost:8050/#debug | Debug mode: debug UI and the server's physics colliders |
| http://localhost:8050/admin/ | Admin panel: server overview, routes, plugins and the pages plugins add |
| http://localhost:8050/api/game/health | Server health endpoint |

Press `.` in the game to open the level editor.

The multiplayer template includes the authoritative server setup, networking boilerplate, and a
working client/server split out of the box.

## What is MavonEngine?

MavonEngine is a full-stack Three.js game engine built on top of [Three.js](https://threejs.org/)
for rendering, [Rapier3D](https://rapier.rs/) for physics, and
[geckos.io](https://github.com/geckosio/geckos.io) for WebRTC-based UDP networking.

Most Three.js game engines focus on single-player or leave multiplayer as an exercise for the
developer. MavonEngine is designed from the ground up for multiplayer — with a unified server-client
architecture, authoritative physics, and real-time networking built in, not bolted on.

## How It Works

The core is a headless `BaseGame` class that both client and server extend from. The server runs
physics and the game loop without rendering. The client extends it with Three.js rendering, camera,
audio, and input. Because both sides share the same entity classes and loop, game logic is written
once and shared — the authoritative server syncs state down to clients each tick.

The server runs a simplified hitbox scene alongside the client's full 3D world, enabling
server-side hit detection, raycasting, and spatial queries without trusting the client. This makes
it viable for competitive PvP games, open-world multiplayer, and physics-based action games.

## Networking

The networking model is inspired by Source engine architecture — a tick-based command buffer with
server-authoritative state, distance-based entity culling, hash-based change detection, and
bandwidth tracking. The client maintains a WebRTC connection via geckos.io with ping monitoring
and state reconciliation.

## Features

- **Three.js rendering** — Custom GLSL shader support, wireframe/armature/physics debug overlays
- **Rapier3D physics** — Kinematic character controller, collider management, real-time debug visualization
- **WebRTC networking** — Real-time data channels, bandwidth monitoring, command buffering
- **Shared entity system** — Write once, run on server and client
- **Skeletal animation** — GLTF + Draco support, smooth fade transitions, efficient skeleton cloning
- **Particle system** — Built-in rain and smoke effects, custom shader support
- **Level editor** — Early WIP, loads directly from the running game instance and stays connected to the server
- **Scenes** — JSON scene files shared by client and server; each side builds only what it needs, and the server
  reloads a scene when the editor saves it
- **Prefab registry** — Community-built assets (grass, water, and more) ready to drop into your scene
- **Engine plugins** — `mavonengine install` adds plugins with their client, server and asset parts;
  `mavonengine build` ships only the assets your game uses. Plugins can build on each other's APIs, and
  `mavonengine asset:publish` copies a plugin's files (such as a mail layout) into your project to change
- **Admin panel** — `/admin/` on the game server, behind the admin token: the runtime, the server's scene graph
  and physics world, routes and plugins, with pages that plugins add (accounts, mail inbox, monitoring)
- **Translations** — `locales/<locale>.json` in the project, `game.t('menu.play')` in the player's language with
  `{placeholders}` and plurals, and `player.locale` on the server for what it sends. Plugins ship their own texts,
  which a project rewords or translates in the same files
- **Gamepad support** — Xbox, PlayStation and generic controllers with deadzones, button labels and rumble
- **Job queue** — Background jobs on the server: `server.queue.dispatch(new MyJob(data))` with retries,
  backoff, delays and failed jobs. In memory by default, in the database when the project has a database plugin
- **Monitoring** — `mavonengine dashboard` in the terminal, or the `@mavonengine/http-monitoring` plugin in the
  admin panel: tick time, CPU, bandwidth, players, logs, HTTP requests and the job queue
- **Latency simulation** — Test your netcode against artificial latency, jitter and packet loss
- **AI assistant support (MCP)** — `mavonengine mcp` lets any MCP client and model inspect the running game:
  server metrics, scenes and entities, the browser tabs' renderer stats, console and screenshots, and one entity
  compared on server and client, and the game's database. It also reads the documentation on mavonengine.com
- **Full TypeScript** — Comprehensive types throughout

## Error pages

The game server answers with an HTML page when a browser asks for something it can't show:

| Page | When |
| --- | --- |
| `401.html` | The admin panel's login prompt was cancelled |
| `403.html` | The admin panel has no token or login yet, and the request isn't from this machine |
| `404.html` | Nothing is at the address |
| `429.html` | Too many failed logins to the admin panel |
| `500.html` | A route threw. Shows the error, except in production (`NODE_ENV=production`) |
| `503.html` | The client isn't built, so there is no game to serve |

`mavonengine asset:publish @mavonengine/core` copies them to `resources/@mavonengine/core/errors/` to change. A file
there named after another status, like `400.html`, is the page for that one. Routes get these pages by
passing an error with a `status` to `next()`. The
comment at the top of each page lists the placeholders, such as `{{ path }}` and `{{ appName }}`. Changes show on the
next request. Deploy `resources/` with the server. Requests under `/api/` and missing files get a short answer instead.

Only `/` and the client's HTML files are pages. A client with a router of its own lists its paths, or uses `true` for
all of them and shows its own page for unknown ones:

```ts
const server = new Server(logger, physicsWorld, {
  client: {
    root,
    routes: ['/lobby/:id', '/settings']
  },
})
```

## Translations

A game's texts live in `locales/<locale>.json` in the project root, one file per language, named after its locale
(`en.json`, `de.json`, `pt-BR.json`). Messages are grouped, with `{name}` where a value goes, and plural forms by the
categories of the language:

```json
{
  "menu": { "play": "Play", "greeting": "Hi {name}" },
  "coins": { "zero": "No coins", "one": "{count} coin", "other": "{count} coins" }
}
```

```ts
game.t('menu.greeting', { name }) // in the player's language
game.t('coins', { count: 3 }) // "3 coins"

await game.setLocale('de') // loads de.json, remembered for the next visit
game.on('localeChanged', () => rebuildTexts()) // also once at the start, when the messages are loaded
```

- **Which language:** what the player picked with `setLocale()`, else the best the game has for the browser's
  languages (`de-AT` reads `de`), else `defaultLocale` from `mavonengine.json` (default `en`). A key the language
  doesn't have is read from the default locale, and a key no language has is shown as it is. `game.locales` lists
  what there is, for a language picker.
- **Loading:** the Vite plugin serves the files at `/locales/`, ships them in the build and tells the game which
  there are; only the player's language and the default are fetched. Wait for `game.localesReady`, or build texts on
  `localeChanged`. Messages can also be added in code: `game.translations.add('en', { … })`.
- **On the server:** it reads the same files, and again when one changes in development. A connected player has
  `player.locale`, from the browser when it connects and then from the game, so the server answers in it:
  `server.game.translations.t('quest.done', { name }, player.locale)`.
- **Plugins** register their texts with `ctx.translations({ en: { … } })` and read them with `ctx.t(key, params,
  locale)`. Their keys are `<package>:<key>`, which is how a project rewords one or adds a language, in the same
  `locales/` files:

```json
{
  "@mavonengine/auth:": {
    "error": { "usernameTaken": "Der Name ist schon vergeben" },
    "mail": { "reset": { "subject": "Passwort zurücksetzen" } }
  }
}
```

In a server plugin, `ctx.localeOf(channel)` is a connection's language and `ctx.requestLocale(req)` the one to answer
an HTTP request in, from its `Accept-Language`.

## Plugins

First-party plugins live in [`packages/plugins`](https://github.com/MavonEngine/Core/tree/main/packages/plugins). Install one with
`npx @mavonengine/cli install <package>`.

| Plugin | Description |
| --- | --- |
| [`@mavonengine/auth`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/auth) | Player accounts, logins and sessions, guests, email confirmation and password resets |
| [`@mavonengine/oauth`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/oauth) | Log in with Google, Facebook or any OAuth 2 provider, into the accounts of the auth plugin |
| [`@mavonengine/stripe`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/stripe) | Subscriptions and one-off purchases by Stripe for the accounts of the auth plugin, with Checkout, the customer portal, webhooks and an admin panel page |
| [`@mavonengine/chat`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/chat) | In-game text chat with rate limiting, mutes, proximity chat and an admin API |
| [`@mavonengine/mail`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/mail) | Mail from the game server, queued and retried, over SMTP or any nodemailer transport, with a dev inbox in the admin panel |
| [`@mavonengine/notifications`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/notifications) | Notifications for players and anything notifiable, in the game and by mail |
| [`@mavonengine/friends`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/friends) | Friends with requests, blocks and who is online, a friends list on screen and logic graph nodes |
| [`@mavonengine/sqlite`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/sqlite) | A SQLite database for the game server and its plugins, on Node's built-in `node:sqlite` |
| [`@mavonengine/http-monitoring`](https://github.com/MavonEngine/Core/tree/main/packages/plugins/http-monitoring) | The game server dashboard in the browser, as a page of the admin panel |

See the [CLI README](https://github.com/MavonEngine/Core/tree/main/packages/cli#writing-a-plugin) for how to write one.

## AI Assistants

Projects created with `mavonengine create` include a `.mcp.json`, so MCP clients that read it (such as Claude Code)
pick up the MavonEngine MCP server automatically. For other clients (Cursor, VS Code, Codex, Gemini CLI, Zed, …),
register it as a stdio server:

```json
{
  "mcpServers": {
    "mavonengine": { "command": "npx", "args": ["-y", "@mavonengine/cli", "mcp"] }
  }
}
```

Every tool is read-only. Scene, entity and client tools only work in development; the docs tools read the live
documentation on mavonengine.com. See the
[CLI README](https://github.com/MavonEngine/Core/tree/main/packages/cli#mavonengine-mcp) for the full list.

## Why a Three.js Game Engine with Multiplayer?

Three.js is the most widely used 3D library for the web, but it's a rendering library — not a game
engine. MavonEngine fills that gap specifically for single or multiplayer: entity management, state machines,
world/chunk streaming, input handling, resource loading, and authoritative networking are all
handled for you.

## Contributing

This is early-stage software built out of real project needs. APIs will change and some parts are
still tightly coupled to specific setups. Contributions and PRs are welcome — see the
[contributing guide](https://mavonengine.com/getting-started/contributing) to get started.

Join the [community](https://mavonengine.com/community) for development discussions.
