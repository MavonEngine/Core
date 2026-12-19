# @mavonengine/oauth

A [MavonEngine](https://mavonengine.com) plugin that lets players log in with Google, Facebook or any other OAuth 2 provider. They get the same accounts as players with a username and password: [`@mavonengine/auth`](../auth) keeps them, hands out the sessions and checks who connects. This plugin does the provider's part, the trip to its login page and back.

Documentation: [Log in with Google or Facebook](https://mavonengine.com/tooling/oauth)

```sh
npx @mavonengine/cli install @mavonengine/sqlite
npx @mavonengine/cli install @mavonengine/auth
npx @mavonengine/cli install @mavonengine/oauth
```

## What it does

- **Google and Facebook** from a client id and a secret. **Any other provider** with its three URLs, see [Other providers](#other-providers).
- **One account per player**: the first login makes an account, every later one logs in to it. The provider's name and email are kept, the email as confirmed when the provider says it checked it (Google does, Facebook doesn't).
- **Guests keep their progress**: a guest who logs in keeps its account, which becomes a full one, unless that login has an account already. Then the player plays on as that one.
- **More than one login per account**: a player who is logged in can add a provider with `linkWith()`, and log in either way after.
- **Nothing secret in the browser's address**: the page fetches its session once it is back, see [How it works](#how-it-works).

## Set it up

Each game registers itself with the providers it wants, and gets a client id and a client secret from each.

1. Tell the plugin the client ids, and the game where it is. The redirect URI is built from `appUrl`:

   ```json
   {
     "appUrl": "https://mygame.com",
     "plugins": {
       "@mavonengine/oauth": {
         "options": {
           "providers": {
             "google": { "clientId": "1234-abc.apps.googleusercontent.com" },
             "facebook": { "clientId": "5678" }
           }
         }
       }
     }
   }
   ```

2. Give the game server the secrets in its environment, never in `mavonengine.json`: the options of a plugin with a client entry are built into the game's client, where every player can read them. A provider with a `clientSecret` in its options stays off, and the log says so.

   ```sh
   MAVONENGINE_OAUTH_GOOGLE_CLIENT_SECRET=…
   MAVONENGINE_OAUTH_FACEBOOK_CLIENT_SECRET=…
   ```

3. Register the redirect URI with each provider, exactly: `https://mygame.com/api/auth/oauth/google/callback`, and the same with `facebook`. The server logs them when it starts. In development that is `http://localhost:<port>/api/auth/oauth/<provider>/callback`, which both providers take for testing.

| Provider | Where | What it wants |
| --- | --- | --- |
| Google | [Google Cloud console](https://console.cloud.google.com/apis/credentials), an OAuth client of the type "Web application" | A consent screen with the scopes `openid`, `email` and `profile`, and the app published: while it is "Testing" only the test users you list can log in |
| Facebook | [Meta for Developers](https://developers.facebook.com/apps), an app with the product "Facebook Login" | The permissions `public_profile` and `email`, a privacy policy URL, a way for users to have their data deleted, and the app switched to "Live": until then only the app's own testers can log in |

A provider that lacks its client id or secret is left off and named in the log; the others work.

## In your game

```ts
import { checkSession } from '@mavonengine/auth/client'
import { completeLogin, loginWith, OAuthError, providers } from '@mavonengine/oauth/client'

// When the page starts: is the browser just back from a login?
try {
  const account = await completeLogin() ?? await checkSession()
  if (account)
    joinServer()
}
catch (err) {
  if (err instanceof OAuthError && err.code !== 'cancelled')
    showError(err.message) // "That login already belongs to another account", …
}

// A button per provider the server has
for (const { id, name } of await providers())
  addButton(`Continue with ${name}`, () => loginWith(id))
```

- `loginWith(provider, { returnTo? })` sends the browser to the provider's login page. It comes back to the page it left, or to the path `returnTo` names, and `completeLogin()` there finishes the login. Call it from a click.
- `completeLogin()` resolves with the account once the browser is back from a login that worked, like `login()` of the auth plugin: the session is kept and the game connects with it. It resolves with `undefined` on a page no login opened, so it can run on every start, and tells of a login once: a second call resolves with `undefined`. The plugin starts finishing the login as soon as the game loads it, whether or not the game calls this. It rejects with an `OAuthError` whose `code` says why a login didn't work:

  | `code` | |
  | --- | --- |
  | `cancelled` | The player backed out at the provider |
  | `expired` | The login took more than 10 minutes, was finished in another browser than it started in, or its session was fetched already |
  | `linked` | `linkWith()`: that login belongs to another account |
  | `disabled` | The account is disabled |
  | `provider` | The provider didn't answer as expected. The server's log says how |
  | `unavailable` | The server has no accounts, or no `appUrl` in production |
  | `failed` | Anything else. The server's log has it |

- `linkWith(provider)` adds the provider to the account that is logged in, e.g. from the account page of a player with a password. `loginWith()` from a logged in player who is no guest logs in to the provider's own account instead.
- `providers()` lists the providers that are set up, `[{ id: 'google', name: 'Google' }]`.
- `loginUrl(provider, options)` starts a login and resolves with the provider's page instead of going there.

The pages of the game and the game server must be on the same origin, as they are when the game server serves the client: the login is tied to the browser by a cookie.

## Logic graphs

A game made of logic graphs needs no code for this: the plugin finishes the login the browser comes back from by itself, and adds these nodes under Accounts in the editor, next to those of the [auth plugin](../auth#logic-graphs).

| Node | |
| --- | --- |
| Log In With | Sends the player to the login page of the Provider set on it, e.g. `google`. The page is left, so the graph starts again when the player is back. With Link, the provider is added to the account that is logged in |
| Login Error | Whether the last login since the page loaded Failed, with its Code and a Message for the player. Read it on start: a login the player came back from without success is over before graphs run |
| On Login Failed | A login couldn't be started, e.g. the server can't be reached. With Code and Message |

A login that worked is the auth plugin's On Login, or its Get Account on start. The nodes only do something in the browser. They need `@mavonengine/core` 0.0.28, On Login Failed 0.0.32.

## Options

| Option | Default | |
| --- | --- | --- |
| `path` | `/api/auth/oauth` | Where the routes are. It is part of the redirect URIs registered with the providers |
| `providers` | none | The providers by id, see below. `false` turns one off |

Each provider:

| Option | Default | |
| --- | --- | --- |
| `clientId` | `MAVONENGINE_OAUTH_<ID>_CLIENT_ID` | The client id the provider gave the game |
| `name` | `Google`, `Facebook`, else the id | Name to show on the button |
| `scopes` | The preset's | What to ask the provider for |
| `params` | none | More query parameters for the login page, e.g. `{ "prompt": "select_account" }` |
| `authorizeUrl`, `tokenUrl`, `userUrl` | The preset's | For [other providers](#other-providers) |
| `fields` | The preset's | Where the user's `id`, `name`, `email` and `emailVerified` are in the provider's answer |

The secret is `MAVONENGINE_OAUTH_<ID>_CLIENT_SECRET` in the server's environment, with the id in capitals and `_` for anything that is no letter or digit: `MAVONENGINE_OAUTH_MY_SSO_CLIENT_SECRET` for `my-sso`.

## Other providers

Any provider that does the OAuth 2 authorization code flow and answers a request with the access token with the user as JSON works, with its URLs. Discord, for one:

```json
{
  "providers": {
    "discord": {
      "name": "Discord",
      "clientId": "1357",
      "authorizeUrl": "https://discord.com/oauth2/authorize",
      "tokenUrl": "https://discord.com/api/oauth2/token",
      "userUrl": "https://discord.com/api/users/@me",
      "scopes": ["identify", "email"],
      "fields": { "id": "id", "name": ["global_name", "username"], "email": "email", "emailVerified": "verified" }
    }
  }
}
```

- The URLs must be `https`, or `http` on `localhost` for a provider in development.
- The code is exchanged with a form POST to `tokenUrl`, with the client secret and the PKCE verifier in the form. The user is fetched from `userUrl` with `Authorization: Bearer <access token>`.
- `fields` name the keys of that answer, a list for the first that has a value. Without them, the id is looked for in `sub` and `id`, the name in `name`, `username` and `login`, the email in `email`, and whether it was checked in `email_verified`.
- The id must never change for a user: accounts are found by it. An email is no id.

## How it works

1. `loginWith()` posts to `<path>/<provider>/start`, with the player's session if there is one. The server answers with the provider's login page and sets a cookie with a random key that only this browser has.
2. The provider sends the browser back to `<path>/<provider>/callback` with a code. The server takes it only once and only from the browser with that cookie, so a link to someone else's finished login logs nobody in. It exchanges the code, together with the client secret and a PKCE verifier, for the user, and logs them in with `auth(server).signIn()`.
3. The server sends the browser on to the game's page with `?oauth=<provider>`, or `?oauth_error=<code>`. Neither says anything secret.
4. `completeLogin()` posts to `<path>/complete`. The server knows the browser by its cookie and hands the session out once, within a minute.

The player only ever comes back to a path on the game's own site, whatever `returnTo` asks for. A game started from more than one address needs one `appUrl`, and players who log in end up there.

## Routes

| Route | |
| --- | --- |
| `GET /api/auth/oauth/providers` | `{ providers }`, each with `id` and `name` |
| `POST /api/auth/oauth/:provider/start` | `{ returnTo?, link? }` → `{ url }`, the provider's login page. Sent with a guest's session, the guest keeps its account; with `link` and any session, the provider is added to that account. 404 for an unknown provider, 401 for `link` without a session, 429 after 30 from one address in 10 minutes, 503 without accounts or `appUrl` |
| `GET /api/auth/oauth/:provider/callback` | Where the provider sends the browser back. Redirects to the game's page |
| `POST /api/auth/oauth/complete` | `{ token, account, expiresAt }` of the login that just came back, once. 404 when none is waiting |

Logins that are under way are kept in the server's memory: a player who is at the provider's page while the server restarts starts over.
