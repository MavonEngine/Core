# @mavonengine/friends

A [MavonEngine](https://mavonengine.com) plugin that lets the players of a multiplayer game add each other as friends. It keeps friend requests, friendships and blocks per account, tells friends who is in the game, puts a friends list on screen, and adds nodes to logic graphs.

```sh
npx @mavonengine/cli install @mavonengine/sqlite
npx @mavonengine/cli install @mavonengine/auth
npx @mavonengine/cli install @mavonengine/friends
```

Restart the game server, and press `O` in the game to open the list.

It needs two things from the project:

- **An auth plugin** such as [`@mavonengine/auth`](../auth), because friends belong to accounts. A connection without an identity has no friends list.
- **A database plugin** such as [`@mavonengine/sqlite`](../sqlite). Without one nothing is kept: every action is answered with an error, and the server says so in its log.

## What it does

- **Friend requests**: a player asks another by name or by account id. The other accepts or declines, and who asked can take the request back. Two players who ask each other are friends at once.
- **Friends**: a friendship goes both ways and either side can end it.
- **Blocks**: a blocked player can't send requests, and a friendship or waiting request with them ends. Nobody is told they were blocked: their requests are answered like those to a player who takes none.
- **Who is online**: friends are told when a friend comes into the game and leaves it. Only friends are.
- **Friends list**: a button and a panel in a corner of the game, built with plain DOM. See [Styling](#styling).
- **Logic graph nodes**: events, actions and values under *Friends*. See [Logic graph nodes](#logic-graph-nodes).
- **An API for your game and other plugins**, on the server and in the browser. See [In your game](#in-your-game).

Names are always shown as text, never as HTML.

## Finding players by name

The plugin remembers the name of every account that connects while it is installed, with whatever auth plugin the project uses. So a player can be added by name once they have played since the plugin was installed, also while they are offline. Names are matched regardless of case. When more than one account goes by a name, the request is refused and has to be made by account id.

## Options

Set them under the plugin in `mavonengine.json`. All are optional.

```json
{
  "plugins": {
    "@mavonengine/friends": {
      "options": {
        "maxFriends": 200,
        "guests": false,
        "toggleKey": "o"
      }
    }
  }
}
```

| Option | Default | |
| --- | --- | --- |
| `maxFriends` | `200` | Most friends an account has |
| `maxRequests` | `50` | Most requests an account has waiting, sent and received each |
| `maxBlocked` | `200` | Most accounts an account blocks |
| `guests` | `false` | Let guest accounts have friends. Off, they neither send nor get requests |
| `presence` | `true` | Tell friends who is in the game |
| `rateLimit` | `20` per `10` s | How many actions a player may ask for within how many seconds: `{ "actions": 20, "perSeconds": 10 }` |
| `ui` | `true` | `false` leaves the friends list out, for a game that shows it itself |
| `toggleKey` | `o` | Key that opens and closes the list |
| `position` | `top-right` | Corner the list sits in: `top-right`, `top-left`, `bottom-right` or `bottom-left` |

## In your game

### In the browser

```ts
import { friends } from '@mavonengine/friends/client'

const list = friends(game)

list.onChange(entries => drawFriends(entries))
list.on(({ type, friend }) => {
  if (type === 'request')
    showToast(`${friend.name} wants to be friends`)
})

await list.request('Ada') // by name
await list.request({ id }) // by account id, e.g. of a player the game clicked
await list.accept(id)
```

- **The list**: `entries` is everyone who is something to the player, and `friends`, `incoming`, `outgoing` and `blocked` are its parts. Each entry has `id`, `name`, `relation`, `online` and `since`. `loaded` says whether the server sent the list since the game connected.
- **Actions**: `request`, `accept`, `decline`, `cancel`, `remove`, `block` and `unblock`. They resolve with what the other player is now, `null` for nothing, and reject with a `FriendsError` whose `message` says why in words and whose `code` is one of the errors in `@mavonengine/friends/protocol`.
- **Events**: `on()` tells `request`, `added`, `removed`, `online` and `offline`. The game also gets them as `friends:event`, and every change of the list as `friends:change`.
- **Your own list**: with `ui: false` nothing is put on screen, and the game draws the list from the above.

### On the server

```ts
import { account, notify } from '@mavonengine/core/Notifications/Notifiable'
import { friends } from '@mavonengine/friends/server'

const api = friends(server)

if (await api?.areFriends(a, b))
  letIntoParty(a, b)

api?.on(async (event) => {
  if (event.type === 'request')
    await notify(account(event.account), new FriendRequest(event.friend.name))
})
```

Accounts are named by id. From a plugin, `ctx.plugin('@mavonengine/friends')` gives the same.

| | |
| --- | --- |
| `areFriends(a, b)` | Whether two accounts are friends |
| `hasBlocked(account, other)` | Whether `account` blocked `other`, e.g. to keep `other`'s messages from `account` |
| `friendsOf(account)` | The ids of an account's friends |
| `list(account)` | Everything the account's game is sent |
| `isOnline(account)` | Whether the account is in the game right now |
| `find(name)` | The account that goes by a name, undefined for none or more than one |
| `request`, `accept`, `decline`, `cancel`, `remove`, `block`, `unblock` | `(account, other)`: do it as `account`. The limits hold; the rate limit and the guest check don't |
| `on(listener)` | Be told `request`, `added` and `removed` for every account, and `online` and `offline` for friends who are connected |
| `forget(account)` | Delete everything about an account, e.g. when it is deleted |

The plugin doesn't notify anyone outside the game. To mail a player about a request they got while away, listen with `on()` and send a notification with [`@mavonengine/notifications`](../notifications).

## Logic graph nodes

The nodes are in the *Friends* category of logic graphs, on both sides.

A player is an account id. In the browser a graph acts for the player itself, so the *Player* inputs are ignored there. On the server a graph says which player it means: the *Player* output of an event, or an id the game gave it.

| Node | |
| --- | --- |
| On Friend Request | A player got a friend request. *Friend* is who asked |
| On Friend Added | Two players became friends. Runs once for each of the two |
| On Friend Removed | A friendship ended |
| On Friend Online, On Friend Offline | A friend of a player came into the game or left it |
| Send Friend Request | Ask a player, by *Friend* (account id) or *Friend Name* |
| Accept, Decline, Cancel Friend Request | Answer a request, or take one back |
| Remove Friend | End a friendship |
| Block Player, Unblock Player | Block by *Friend* or *Friend Name*, unblock by *Friend* |
| Is Friend | Whether a player is a friend, online, or blocked |
| Friend Count | How many friends a player has, how many are online, and how many requests wait |

- **Events** have *Player*, *Friend* and *Friend Name* outputs. In the browser they run for the player itself, on the server for every player it happens to.
- **Actions** don't wait for the server: what comes of them arrives as an event. One that isn't done is logged.
- **Values on the server** are only known of players who are connected, and are false or zero for others.

## Styling

The list is a `.mavonengine-friends` element. Its colours are CSS custom properties, which a game sets on it or any parent:

```css
.mavonengine-friends {
  --friends-bg: rgb(20 10 30 / 85%);
  --friends-accent: #ff8ad8;
  --friends-online: #7dffb0;
}
```

The others are `--friends-text`, `--friends-muted` and `--friends-border`. `friends(game).panel` is the list itself, with `show()`, `hide()` and `toggle()`.

## Not yet

- No admin page.
- No groups such as parties or guilds: those have members and roles, which is another plugin.
- Deleting an account in the auth plugin doesn't remove it from friends lists by itself. Call `forget(account)` when your game deletes one.
