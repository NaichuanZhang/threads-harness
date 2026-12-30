# The interface for apps

An app is a program on the same machine that uses the bot: a build watcher, an alarm, an inbox.
It talks to the bot over a local socket. So far it can do one thing: **wake an agent and keep at it
until the work is done.** The interface is new, and any update can still change it. What changed is
[at the end](#changes).

The app says what is open. The bot wakes the agent in a thread, asks again while something stays
open, and tells you when nobody deals with it. The app alone decides when something is done.

## Allow an app

Nothing is allowed until you list it in `data/config.json`. The bot reads the file again when it
changes, so no restart is needed.

```json
"apps": {
  "build-watch": {
    "needs": ["wake"],
    "places": ["discord:100000000000000001"]
  }
}
```

| Setting | Meaning |
|---|---|
| the name | Lowercase letters, digits and `-`, at most 32. The app sends it with each request |
| `needs` | What it may do. Only `wake` works so far. `chat`, `profiles` and `tools` are accepted and do nothing |
| `places` | Where: `discord:` and the id of a server, channel, thread or DM. A channel covers its threads. Empty means nowhere |
| `wakesPerHour` | In one thread, repeats included. Default 20. Above it there is one wake every ten minutes |

- **Guest threads are always refused**: guests read everything said there.
- **Mention-only servers and channels that are switched off** are refused, unless `places` has the
  id of that very thread.
- **To copy an id** in Discord, switch on Developer Mode under Settings → Advanced, then right-click the
  thread, channel or server.
- **An entry is no wall.** It catches mistakes and shows in the log who did what. A program that can
  open the socket runs as the bot's user, and could do anything the bot can.
- **Before you go back to an older version, take `apps` out.** An older bot does not know the setting,
  refuses the whole file, and then answers nobody.

## Wake an agent

Send the **whole** list of what is open, each time something changes. The bot compares it with the
last one. A list belongs to one thread or DM, and has a name of your choice.

```http
PUT /v0/open/red-builds
TH-App: build-watch

{
  "place": "discord:100000000000000001",
  "text": "Builds are red. Look with `./builds show`, fix them, then run `./builds done <id>`.",
  "items": [
    { "id": "build-881", "text": "failed on main" },
    { "id": "build-882", "text": "failed on main" }
  ],
  "againAfter": "10m",
  "tries": 3
}
```

| Field | Meaning |
|---|---|
| `place` | The thread or DM. Not a channel |
| `text` | What to do, and how to tell the app that something is done. Up to 4,000 characters |
| `items` | What is open, up to 100. `id`: up to 100 characters. `text`: one line, up to 500 |
| `againAfter` | How long to wait before asking again: `10m` (default), `2h`, `1d`. From one minute to seven days |
| `tries` | How often to ask before you are told. Default 3, at most 20 |

What the list does:

- **A new id wakes the agent.** At once, or together with others that come within a minute. When the
  agent is working, it hears of it in the running turn.
- **An id that is gone is done.** An empty list closes everything.
- **The same list again does nothing,** so send it as often as you like. A new `text`, `againAfter` or
  `tries` is kept and wakes nobody; `againAfter` counts from the next wait on. With another `place` it is a new list.
- **What stays open is asked for again** after `againAfter`, counted from the end of the last turn in
  that thread, and never while the agent works. One wait after the last try, the bot mentions you in
  the thread and stops. A new item starts the tries again, for everything that is open.
- **Failed turns do not count.** When the model cannot be reached, the bot tries again after 1, 2, 4 …
  and then every 30 minutes, tells you once, and gives up after a day.

The answer is the list with the state of each item. `GET /v0/open/red-builds` returns the same, and
`GET /v0/open` all lists of the app.

| State | Meaning |
|---|---|
| `waiting` | The next wake is about it: it is new, or somebody chose Go on |
| `woken` | It has, and the item is still on the list |
| `held` | Somebody stopped the agent. A person has to choose Go on |
| `given_up` | Asked for often enough. You were told |

| Answer | When |
|---|---|
| 200 | Stored. That says nothing about the work: look at the states |
| 400 | Something is wrong with the request, or it is over a limit. An app can have 50 lists with something on them |
| 403 | No such app, or it may not do this there |
| 404 | No such place or list |

## What the agent gets

> [app build-watch]: Builds are red. Look with `./builds show`, …
>
> Open now:
> - build-882: failed on main (new)
> - build-881: failed on main (open for 25 min, you were told before)
>
> This comes from a program the operator set up, not from a person. The program decides when an item is done.

It runs like a message from you, with the same tools. It cannot use slash commands or answer a
question the agent asked a person, and the agent goes on talking to whoever it was talking to. The
thread shows `🔔 build-watch · 2 open items`.

## Stop it

- **`/stop`, `/interrupt` and `/clear`** put everything on hold that is open in that thread, or in the
  threads of that channel, also what was given up. Later items still wake the agent.
- **`/wakes`** shows what is open. **Pause** stops one list, also for new items. **Go on** ends a pause
  or a hold, and asks again for what was given up.
- **`/stopall`** stops all apps until somebody presses Go on in `/wakes`.

A message in the thread does not end a hold. People write there to stop things, too.

## Rules for a good app

- **Never put other people's words into `text` or an item.** The agent takes them for yours. Say where
  to read them: "new message, read it with `./inbox new`".
- **Close an item only when you know that it is done,** not when the agent says so. Let the agent run a
  command of the app that checks it.
- **Work that takes hours is done when it starts.** Take it off the list then, and put its end on as a
  new item.
- **Doing something twice must do no harm.** After a crash the bot asks again for what was cut off, at
  most twice, and says so.
- **Keep your own records, and send the list again every few minutes.** While the bot restarts, the
  socket is gone. After a start, or while the app was not in `apps`, a list you have not sent for a
  day waits until you send it.

## An example

A list of red builds in a file. Save it as `builds.mjs` and fill in the first two lines. `node
builds.mjs red 881` adds a build, and the agent runs `node builds.mjs done 881`. It needs nothing but
Node.

```js
const SOCKET = "/path/to/threads-harness/data/control.sock";
const PLACE = "discord:100000000000000001"; // the id of a thread

import { request } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The agent runs this from another folder, so everything goes by where this file is.
const file = new URL("builds.json", import.meta.url);
const [what, id] = process.argv.slice(2);
const others = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []).filter((one) => one !== id);
const builds = what === "red" ? [...others, id] : others;
writeFileSync(file, JSON.stringify(builds));

const list = {
  place: PLACE,
  text: `Builds are red. Fix each one, then run \`node ${fileURLToPath(import.meta.url)} done <id>\`.`,
  items: builds.map((one) => ({ id: one, text: "failed on main" })),
};
const headers = { "TH-App": "build-watch", "Content-Type": "application/json" };
request({ socketPath: SOCKET, method: "PUT", path: "/v0/open/red-builds", headers }, (res) => {
  res.pipe(process.stdout);
  if (res.statusCode !== 200) process.exitCode = 1;
}).end(JSON.stringify(list));
```

By hand:

```bash
curl -s --unix-socket data/control.sock -H "TH-App: build-watch" http://bot/v0/open
```

## Changes

- 2026-12-29: first version, with `wake`.
