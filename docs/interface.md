# The interface for apps

An app is a program on the same machine that uses the bot: a build watcher, an alarm, an inbox.
It talks to the bot over a local socket, and can do four things:

- **[Wake an agent](#wake-an-agent)** and keep at it until the work is done.
- **[Take part in a thread](#take-part-in-a-thread)**: see what happens there, post messages, and ask people with buttons.
- **[Keep its own places](#keep-your-own-places)**: which threads are its own, which belong together, who answers there, and which stay open.
- **[Give tools to an agent](profiles.md#tools-of-an-app)** that has a profile, and so nothing but what it is given.

An app uses the bot through this page and nothing else: the bot's database, folders and config file are its
own ([why](decisions/0001-only-through-the-contract.md)).

The interface is new, and any update can still change it. What changed is [at the end](#changes).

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
| `needs` | What it may do: `wake`, `chat`, `places`, `tools`. `profiles` is accepted and does nothing: [profiles](profiles.md) are yours to write |
| `places` | Where: `discord:` and the id of a server, channel, thread or DM. A channel covers its threads. Empty means nowhere. With the need `places` the app [adds others itself](#keep-your-own-places) |
| `tools` | What it offers to agents, see [Profiles](profiles.md#tools-of-an-app). For those the profile says where, not `places` |
| `wakesPerHour` | In one thread, repeats included. Default 20. Above it there is one wake every ten minutes |

- **No agent is woken in a guest thread**: guests read everything said there. In mention-only servers
  and in channels that are switched off it is refused as well, unless `places` has the id of that very
  thread. For `chat` only `places` counts.
- **To copy an id** in Discord, switch on Developer Mode under Settings → Advanced, then right-click the
  thread, channel or server.
- **While the bot starts** the socket is there already, and everything but `/health` answers with a 503. Try again a few
  seconds later.
- **An entry is no wall.** It catches mistakes and shows in the log who did what. A program that can
  open the socket runs as the bot's user, and could do anything the bot can.
- **Before you go back to an older version, take `apps` out.** An older bot does not know the setting,
  refuses the whole file, and then answers nobody. The same goes for a need it does not know.

## Wake an agent

If all you need is to look at something every few minutes, write a [plugin with a check](plugins.md#a-check): the bot
runs it, so there is no program to keep alive, and it opens the threads. What follows is for a program of your own.

The app says what is open. The bot wakes the agent in a thread, asks again while something stays
open, and tells you when nobody deals with it. The app alone decides when something is done.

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
| `gather` | What is new within this time after a wake waits, and shares the next one: `1m` (default), `5s`, `0s`. At most an hour. Short for somebody who waits for an answer; `wakesPerHour` still holds |
| `tries` | How often to ask before you are told. Default 3, at most 20 |

What the list does:

- **A new id wakes the agent.** At once, or together with others when the last wake was less
  than `gather` ago. When the agent is working, it hears of it in the running turn.
- **An id that is gone is done.** An empty list closes everything.
- **The same list again does nothing,** so send it as often as you like. A new `text`, `againAfter`,
  `gather` or `tries` is kept and wakes nobody; `againAfter` counts from the next wait on. With another `place` it is a new list.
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

### What the agent gets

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

### Stop it

- **`/stop`, `/interrupt` and `/clear`** put everything on hold that is open in that thread, or in the
  threads of that channel, also what was given up. Later items still wake the agent.
- **`/wakes`** shows what is open. **Pause** stops one list, also for new items. **Go on** ends a pause
  or a hold, and asks again for what was given up.
- **`/stopall`** stops all apps until somebody presses Go on in `/wakes`.

A message in the thread does not end a hold. People write there to stop things, too.

### Rules for a good list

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

### An example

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

## Take part in a thread

For an app with `chat` in its `needs`. Nothing here starts an agent or tells it anything, except the `notes` of
[a thread that it opens](#open-a-thread), for which it needs `wake` too.

### What happens there

```http
GET /v0/events?after=5f0c1a2b-1041&wait=30
TH-App: deploys
```

```json
{
  "events": [
    {
      "type": "message.new",
      "at": "2030-01-01T10:00:00.000Z",
      "place": "discord:100000000000000002",
      "parent": "discord:100000000000000001",
      "message": {
        "id": "100000000000000003",
        "at": "2030-01-01T10:00:00.000Z",
        "author": { "id": "100000000000000004", "name": "Someone", "role": "allowed", "bot": false },
        "text": "Is it out yet?"
      }
    }
  ],
  "cursor": "5f0c1a2b-1042"
}
```

Ask without `after` first: that gives you the `cursor` of now. Then ask again and again with the last
cursor you got. `wait` is how many seconds the bot may wait for something to happen, at most 30. One
answer has up to 100 events, or `limit`. Events are kept for seven days, so keep the cursor in a
file and nothing is lost while your app is off. They keep the text of a deleted message for that
long too.

| `type` | What happened | With it |
|---|---|---|
| `message.new`, `message.edited` | Somebody wrote or changed a message. Changes by the bot itself are left out | `message` |
| `message.deleted` | A message is gone | `message.id` |
| `reaction.added`, `reaction.removed` | Not those of the bot itself, and none in DMs. Without `by` everybody's are gone, and without `emoji` all of them | `message.id`, `emoji`, `by` |
| `turn.started` | An agent began to work | `by.kind`: `person`, `app`, `schedule`, or `agent` when it began by itself |
| `question.asked` | It asks something, and waits | `question`, `options` |
| `question.answered` | It waits no more | `how`: `answered`, `timeout`, or `cancelled` when the agent was stopped. Not what the answer was |
| `used` | What an answer took, a side question's too. After a crash it is missing | `model`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `durationMs`, and `costUsd`, which is null on a plan or a model server |
| `turn.ended` | It stopped working. No event when the bot goes down | `by` as above, and `how`: `done`, `error`, `person` (somebody stopped it) or `limit` (it took too long) |
| `pressed` | Somebody used one of your [buttons](#ask-with-buttons) | See there |
| `gap` | Something may be missing, in any place: the bot was off, lost its connection, or did not have your app in its config. Read your places again | `reason` |

- **`role`** says who somebody is to the bot: `operator`, `allowed` (may use the bot), `outsider`
  (everybody else, and other bots) or `self`, the bot. Go by it and by the id, never by the name.
- **The last message of an agent can come after `turn.ended`:** a long answer takes a while to post.
- **Messages of the bot** are those of its agents and of all apps. One that an app posted has
  `sentBy`, with the app and its id for the message. What only one person gets to see is left out.
- **410** means that the events after your cursor are gone. The answer has a new `cursor`. Read your
  places again and go on with that one.

Answers to guests come from no agent, so there are only their messages.

Files are in `message.files`, with a link that Discord ends after a day. What somebody forwards is in
`message.forwarded`.

### What a place is like now

`GET /v0/places/discord:<id>` tells the name, the server, the last message, for a thread whether it is `archived` or
`locked`, for a channel its `type`, and what counts there: its
`context` (where each thread is on its own, `<name>.<id of the thread>`), how the bot `answers` people
(`mentions`, `never`, or null for as usual), and the `model` and `effort` that were `chosen` for that very
place. `agent` is what the agent does:

| `agent.state` | Meaning |
|---|---|
| `none` | No agent is running. The next message starts one, and it knows what was said before |
| `idle` | It waits for a message |
| `working` | |
| `waiting` | It has asked a person something |

`GET /v0/places/discord:<id>/messages` has the newest 50 messages, oldest first, or up to 100 with
`limit`. With `?after=<id of a message>` it has those that came next, and `more` says whether there are
others. Go on with `last` from the answer, not with the last message in it: Discord's own notices are
left out. With `notices=1` they are there as well, and have a `notice` such as `userJoin`.

`GET /v0/places/discord:<id>/messages/<id of a message>` has one message. Read this way, messages have their
`reactions`, and `mine` says which are the bot's.

### Post a message

```http
PUT /v0/messages/deploy-1.4
TH-App: deploys

{ "place": "discord:100000000000000001", "text": "Version 1.4 is out." }
```

`deploy-1.4` is your own id for it. The first time, the message is posted. Send the same again and
nothing happens. Send another text and **the message changes**. So when you are not sure, just send it again.

| Field | Meaning |
|---|---|
| `place` | A thread, DM or channel |
| `text` | Up to 2,000 characters, together with the people in `mention` |
| `files` | Up to 10, as full paths on the bot's machine |
| `mention` | Ids of who is notified. A name in the text alone notifies nobody |
| `silent` | `true`: no notification |
| `previews` | `false`: Discord shows nothing below the message about the links in it |
| `replyTo` | The id of a message in the same place |
| `thread` | Opens a thread with this name on the message. In a forum it is the name of the post, and has to be there |
| `buttons`, `menus`, `for` | See below |

The answer has Discord's id in `message`, the new `thread`, and a `state`.

| Status | `state` | Meaning |
|---|---|---|
| 200 | `sent` | It is there |
| 502 | `failed` | Discord refused it. Sending it again tries again |
| 502, 503 | `sent` | It is there, but your change of it, or its thread, is not. Send it again |
| 503 | `unsure` | Discord did not say whether it arrived. `error` says whether you can send it again. It is never posted twice |
| 503 | | Discord could not be asked. Nothing was sent |
| 409 | | You changed something that cannot change: `place`, `files`, `replyTo` or `thread` |
| 410 | `deleted` | Somebody deleted the message. It does not come back. While the bot is off it does not see that, and notices at your next change |

`GET /v0/messages/deploy-1.4` answers 200 with the `state` whenever it knows the id. An `unsure` message
turns into `sent` when Discord reports it after all.

An id is remembered for 90 days after its last change.

**A message that the bot posted before** becomes yours with `"adopt": "<id of the message>"` in the first
request. From then on it says what you send. Buttons and previews that were on it are gone, and its files stay. It cannot
be one of another app.

### Open a thread

```http
PUT /v0/threads/order-5
TH-App: inbox

{
  "place": "discord:100000000000000001",
  "name": "Order 5",
  "notes": "# Order 5\nRun `./orders show 5` first. The customer does not see this thread.",
  "people": ["100000000000000004"]
}
```

For a thread without a message above it. With one, and in a forum, send a [message](#post-a-message) with a
`thread`. `order-5` is your own id for it: the same request again opens no second one, and the answer has the
`thread` and its `state`.

| Field | Meaning |
|---|---|
| `place` | The channel |
| `name` | Up to 100 characters. It counts when the thread is opened. [To change it later](#name-a-thread) |
| `notes` | What its agents read first, each time, up to 20,000 characters. For this the app needs `wake` as well |
| `people` | Who is added, and so has the thread in their list. Sent again, whoever left is added again, unless the thread is closed |

The notes are written to the `CLAUDE.md` in the thread's folder, where the agent adds its own. They are not changed once
it has some: the answer says `"notes": false` then. Agents take them for your words, so never put other people's in there.
An agent with a profile has no notes, and a [lean one](configuration.md#other-model-servers-modelservers) does not get them.

| Status | `state` | Meaning |
|---|---|---|
| 200 | `there` | |
| 502 | `failed` | Discord refused it. Sending it again tries again |
| 502 | `there` | The thread is there, and everybody who can be added is. `error` names the others |
| 503 | `there` | The thread is there, but Discord did not answer. Send it again |
| 503 | `unsure` | Discord did not say whether it is there. Send it again: the bot looks for it first. `error` says how long to wait |
| 400, 409 | | No thread can be opened there, or the id has one in another place |
| 410 | `deleted` | Somebody deleted the thread. A new one needs another id |

### Give a sign

- `PUT /v0/places/discord:<id>/messages/<message id>/reactions/👀` adds a reaction of the bot to any message
  there, and `DELETE` removes it. Encode the emoji. One of the server's own is `name:id`.
- `POST /v0/places/discord:<id>/typing` shows for about ten seconds that the bot is typing.

### Ask with buttons

```json
{
  "place": "discord:100000000000000001",
  "text": "Version 1.4 is ready. Deploy it?",
  "buttons": [
    { "id": "yes", "label": "Deploy", "color": "green" },
    { "id": "later", "label": "Later", "ask": "When?" }
  ],
  "menus": [
    { "id": "where", "label": "Where", "options": [{ "id": "eu", "label": "Europe" }, { "id": "us", "label": "America" }] }
  ],
  "for": ["allowed"]
}
```

- **`color`** is `blue`, `green`, `red` or `gray`.
- **`ask`** opens a text box with that question first, at most 45 characters.
- **`many`** on a menu lets people pick several. An option can have a `hint`, and `"chosen": true` when it is picked already:
  Discord gives you all that are picked, so somebody who adds one to these does not lose the others.
- **`for`** says who may use them: `operator`, `allowed` (the default), `anyone`, or the ids of people.
- **`notices`** are what the bot says by itself, in English unless you give it other words: `notYours` to
  somebody else, `busy` during another click, `noAnswer` when you do not answer, and `closed` afterwards.

A click reaches you as an event, and **you have 30 seconds to answer**. The person sees nothing until then.

```json
{ "type": "pressed", "press": "100000000000000005", "until": "2030-01-01T10:00:30.000Z", "control": "later", "text": "Tomorrow at ten", "message": { "id": "100000000000000003", "sentBy": { "app": "deploys", "id": "deploy-1.4" } }, "by": { "id": "100000000000000004", "name": "Someone", "role": "operator" } }
```

```http
POST /v0/presses/100000000000000005
TH-App: deploys

{ "text": "I will ask again tomorrow.", "close": true }
```

| Field | Meaning |
|---|---|
| `text` | Shown to the person who clicked. With `"everyone": true` it is a message for all, and yours: `press-<id>` |
| `close` | `true`: that was the last click. Nothing on the message works any more, until you send it with other buttons. The message has `used` then, with the button |

A 502 means that not all of it could be shown. It counts all the same, and cannot be sent again.

- **What was picked** in a menu is in `picked`, what was typed in `text`.
- **A second click has to wait** for your answer to the first. After 30 seconds the person is told that
  you did not answer, the buttons work again, and your answer gets a 410.
- **After `until` a click is over.** Your app gets it all the same when it was off, but the person was told
  that there was no answer, and may have done something else. Do not act on it.
- **So the same wish can come twice.** Look up whether it is done already before you do anything that
  cannot be undone, and do not trust that your answer was seen.
- **When the question changes, such as a price, give the buttons new ids.** Clicks on the old ones are
  then refused, also from somebody who still has the old text on the screen.

### An example

It asks whether to deploy, and ends with 0 for yes. Save it as `ask.mjs`, fill in the first two lines, and
run `node ask.mjs 1.4`.

```js
const SOCKET = "/path/to/threads-harness/data/control.sock";
const PLACE = "discord:100000000000000001"; // the id of a channel or thread

import { request } from "node:http";

function bot(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { "TH-App": "deploys", "Content-Type": "application/json" };
    request({ socketPath: SOCKET, method, path: `/v0/${path}`, headers }, async (res) => {
      let text = "";
      for await (const part of res) text += part;
      const reply = JSON.parse(text);
      if (res.statusCode === 200) resolve(reply);
      else reject(new Error(reply.error));
    }).on("error", reject).end(body && JSON.stringify(body));
  });
}

const id = `deploy-${process.argv[2]}`;
let { cursor } = await bot("GET", "events"); // before it asks, so that no click is missed
const { used } = await bot("PUT", `messages/${id}`, {
  place: PLACE,
  text: `Version ${process.argv[2]} is ready. Deploy it?`,
  buttons: [{ id: "yes", label: "Deploy", color: "green" }, { id: "no", label: "Not now" }],
});
if (used) process.exit(used === "yes" ? 0 : 1); // it was answered before

for (;;) {
  const next = await bot("GET", `events?after=${cursor}&wait=30`);
  cursor = next.cursor;
  const click = next.events.find(({ type, message }) => type === "pressed" && message.sentBy.id === id);
  if (!click) continue;
  const isYes = click.control === "yes";
  await bot("POST", `presses/${click.press}`, { text: isYes ? "Deploying." : "Not deployed.", everyone: true, close: true });
  process.exit(isYes ? 0 : 1);
}
```

## Keep your own places

An app that opens a thread for each customer, say, would need you to edit the config each time. With the need
`places` it says itself where it works. So give that only to an app that may work wherever the bot is.

```json
"apps": { "inbox": { "needs": ["wake", "chat", "places"] } }
```

```http
PUT /v0/places
TH-App: inbox

{
  "places": ["discord:100000000000000001", "discord:100000000000000002"],
  "contexts": {
    "customer-17": { "places": ["discord:100000000000000001"] },
    "new-requests": { "places": ["discord:100000000000000030"], "threadsApart": true }
  },
  "answers": { "discord:100000000000000040": "mentions", "discord:100000000000000002": "never" },
  "keepOpen": ["discord:100000000000000001"]
}
```

| Field | Meaning |
|---|---|
| `places` | Where the app works, besides the `places` in the config. Servers, channels with their threads, threads and DMs |
| `contexts` | Places that share what they know with each other only, as [in the config](configuration.md#work-that-must-not-mix-contexts). The name is lowercase letters, digits and `-`, at most 48 |
| `answers` | How the bot answers people there by itself. `mentions`: only who mentions it directly, also in threads it opened. `never`: nobody, because the app sees to it |
| `keepOpen` | Optional: [threads that stay open](#keep-threads-open) |
| `released` | Optional: places that leave their context for good |

Send the **whole** each time something changes. It counts at once and outlives a restart, and the same again
does nothing, so send it as often as you like. Work it out from your own records: then a request that got lost
is made good by the next. The first three fields have to be there, empty for none.

- **A place stays in its context** when it is in none of them any more, so that a list that came out short
  mixes nothing. It leaves when another context has it, or when it is in `released`. While one stays behind,
  so does `threadsApart`. Forks of a thread, and threads that its agent
  opened, go where it goes when they were made while it was in a context. List those from before, and those
  that should stay.
- **The config wins** where it has the same place in another context. The answer then has it under `problems`,
  and everything else counts. A context with the same name as one in the config is that one, with the places
  of both.
- **Another app's are not yours.** The same place in contexts of two apps, or the same name for two contexts,
  is refused with 409, and nothing of the request counts.
- **The name of a context is the name of its memory.** Take something that never changes and is never used
  again, such as a number of yours, and not what the customer is called.
- **A thread that was on its own takes its memory along** into the context it gets. That is for a request that
  becomes somebody's work. From then on it belongs to that context, and does not come out with the thread again.
- **An agent that is there** is ended before its next message when its context is another one. One that works
  finishes first. The next one goes on with the conversation, and still knows what was said.
- **`answers` only makes the bot quieter**, and the strictest counts, of the thread, its channel, its server
  and the config. Commands and buttons still work, but what somebody types is no answer to an agent's
  question. It does not stop your own wakes, but those of others, unless their `places` list the thread
  itself. In guest threads the config decides.
- **Places are not looked up** in Discord, so one that is gone does no harm. A category is refused.
- **Limits** of one request: 5,000 places, where one that is in two of the fields counts twice, and 1,000
  contexts. `keepOpen` counts too.

`GET /v0/places` returns what the bot keeps for your app, and under `problems` what the config overrules and which
threads it cannot keep open. What
counts in one place, whoever said it, is in `GET /v0/places/discord:<id>`. Answers are 200, 400 for a mistake
in the request, 403 without the need, and 409 as above.

When the app is taken out of the config, its `places` and `keepOpen` no longer count. Its `contexts` and `answers` stay,
because taking out an app must not mix what it kept apart. To look at them, and to remove them:

```bash
curl -s --unix-socket data/control.sock http://bot/places
```

```bash
curl -s --unix-socket data/control.sock -X DELETE http://bot/places/inbox
```

**Before you go back to an older version,** copy `contexts` from there into the config, without the places
under `problems`, and into the context of the same name where there is one. `places` go into the app's entry, and servers with
`mentions` into `mentionOnlyGuildIds`. Then take out the need. 
**An older bot refuses a field that it does not know,** with a 400 that names it, and nothing of the request counts. So
send the rest again without it, and with it once the bot is newer. That goes for every request here.

### Keep threads open

Discord hides a thread from everybody's list when nothing has happened in it for a while, a week at most, and
closes it some time later. Whoever waits for an answer does not find it again. A thread in `keepOpen` is opened
again at once, whoever closed it. And a day before it would be hidden, the bot changes its settings back and
forth, which Discord counts as activity. Nobody sees that, and nothing is posted.

- **Lock a thread to close it** for good, or take it off the list.
- **What was closed while the bot was off** is opened when it is back.
- **Take off what is finished.** Discord allows 1,000 open threads in a server.
- **The bot has to be able to write there.** In a thread that somebody else opened, it needs Manage Threads
  as well, to keep it from being hidden. What does not work is under `problems`, with the reason, as soon as the
  bot has tried it: look with `GET /v0/places` a minute later.
- **It ends when the app, or its need, is taken out of the config.**

### Name a thread

`PUT /v0/places/discord:<id>/name` with `{ "name": "Order 5, paid" }`. It opens a closed thread. Discord
allows two new names in ten minutes. Above that the answer is a 503, and says how long to wait.

### See where the bot is

To find the channel that somebody means, and to check that you can work there.

| `GET` | What you get |
|---|---|
| `/v0/bot` | `id` and `name` of the bot, the id of its `operator`, and `invite`, the link that adds it to a server with all it needs. Also with the need `chat` |
| `/v0/servers` | All servers it is in: `place`, `name`, and `permissions`, Discord's number for what it may do |
| `/v0/servers/discord:<id>` | One of them, with its `channels`: `place`, `name`, `type` (`text`, `announcement`, `forum`, `media`, `voice`, `stage`, `category` or `other`), the `category` it is in, and the bot's `permissions` in that very channel |
| `/v0/servers/discord:<id>/threads` | The open threads: `place`, `name`, `parent`, `owner`, `lastMessage` |
| `/v0/servers/discord:<id>/members/<user id>` | One person: `id`, `name`, `role`, `bot`. 404 when they are not there |

These are all servers of the bot, and not only the app's places: what you find there can become one.

### Ask for a channel

```http
PUT /v0/servers/discord:100000000000000009/channels/orders-robin

{ "topic": "What Robin ordered" }
```

From then on the server has a text channel with this name. Where there is one already, that is the one you get, and it stays
as it is. So it does not matter how often you ask. The answer has its `place`, and `isNew` says whether it was made just now.

The name has small letters, digits and `_`, with one `-` between two words, because that is what Discord makes of every other one. `topic` and `category` (the
place of a category) are optional. The bot has to be allowed to manage channels in that server. Its invitation does not ask for
that: give it the permission there.

| Status | Meaning |
|---|---|
| 400, 404 | A name that Discord would change, or the bot is not in that server |
| 502 | Discord refused it. `error` says which permission is missing |
| 503 | Discord did not answer, or did not say whether the channel is there. Send it again, in the second case after ten seconds: the bot looks for it first |

A new channel is not one of your places by itself. Who sees it is up to the server.

### Choose who answers

```http
PUT /v0/places/discord:100000000000000001/model

{ "model": "work", "effort": "high" }
```

The same as `/model set` and `/effort` in that thread or DM, which has to be one of the app's places. `model`
is the exact id of a model, the name of a model server, or `default`. `effort` is `low`, `medium`, `high`,
`xhigh`, `max` or `default`, and counts on a model server only if its entry says which levels it takes. What
you leave out stays.

**The bot [tries it out first](configuration.md#choosing-the-model-model-set)**, model and effort together, and changes neither
of them if no OK comes back. So the answer can take a minute, and three for a model server. Mostly it is there at
once, because a model that is in use is not tried again.

**Send it once, when you decide it,** and not together with your list: a person can choose something else
afterwards, and the next request would undo that. A conversation that is there moves to the new model. When
that is another agent or server, [it gets what was written](configuration.md#choosing-the-model-model-set),
and its server gets to read it.

| Answer | When |
|---|---|
| 200 | `model` and `effort` as they are chosen now. `state` says when that counts: `now`, `later` (once the running reply is done), `next` (with the next message, also when it was chosen before), `same` (the agent that is there has it already, or this effort was chosen before) |
| 400 | No such model, or the place is a channel |
| 403, 404 | Not one of its places, a guest thread, or no such place |
| 409 | A [profile](profiles.md) decides it there |
| 502 | The model does not work, with the reason. Nothing has changed |
| 503 | Discord does not answer, or the model did not in time or is overloaded. Nothing has changed, and it may work later |

## Changes

- 2027-01-01: a model and an effort are tried out before they are set, so that answer can take longer. `warning` no longer comes, because nothing is unverified.
- 2027-01-01: a text channel that an app asks for by its name.
- 2027-01-01: options of a menu that are `chosen` already, `question.answered`, and time for big files on a slow line.
- 2027-01-01: threads that stay open (`keepOpen`), that an app opens and names, and a look at the servers. One message by
  its id, `reactions`, `notices`, `previews` and `adopt`.
- 2027-01-01: `places`: an app keeps its own places, contexts and how the bot answers there, and chooses the model.
- 2026-12-30: `tools`, for agents with a profile.
- 2026-12-30: `chat`: events, places, messages, reactions and buttons.
- 2026-12-29: first version, with `wake`.
