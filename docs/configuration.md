# Configuration

Two files, both gitignored. `npm run setup` creates them, and can be run again to
change the bot token, the operator or the Anthropic key:

- **`data/config.json`** says who and where: the operator, allowed users,
  servers and local LLM host. Copy `config.example.json`.
- **`.env`** holds secrets and runtime tuning. Copy `.env.example`, which also
  lists the less common settings (model router, browser).

## Setting it up by hand

What `npm run setup` does, step by step:

1. Create an application in the [Discord developer portal](https://discord.com/developers/applications).
2. **Bot** page: turn on **Message Content Intent**, and copy the token.
3. **OAuth2 → URL Generator**: pick the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Embed Links, Send Messages in Threads, Create Public Threads, Manage Threads, Read Message History, Add Reactions, Attach Files, Create Polls, Send Voice Messages, Pin Messages, Create Events, Connect and Speak. Open the URL and add the bot to your server. Add Manage Channels only if it should also tidy up your channels when you ask, or if an [app](interface.md) of yours makes channels.
4. Copy the templates:

   ```bash
   cp .env.example .env
   mkdir -p data && cp config.example.json data/config.json
   ```

5. In `.env`, set `DISCORD_BOT_TOKEN` and `ANTHROPIC_API_KEY`. For a proxy, remove the `ANTHROPIC_API_KEY` line and set `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. For a cloud account, see [What Claude runs on](#what-claude-runs-on).
6. In `data/config.json`, replace the example `discord.operatorUserId` with your own Discord user id, in quotes. To find it, turn on Developer Mode in Discord, right-click your name and choose **Copy User ID**.

## If you used the web dashboard

It is gone, and so is its HTTP API. In Discord, use:

- `/logs` for the logs, `/ping` for the status
- `/soul` for the personality, `/config` for the settings of a channel
- `/skills` for skills, `/cron` for scheduled tasks

Memory files are in `data/`. The list of past sessions has no replacement.

Its settings in `.env` have a new name or no use:

| Old | New |
|---|---|
| `GATEWAY_PORT` | `BROWSER_VIEW_PORT` |
| `GATEWAY_HOST` | `BROWSER_VIEW_HOST` |
| `GATEWAY_PUBLIC_URL` | `BROWSER_VIEW_URL` |
| `GATEWAY_TOKEN` | None, remove it. Each live-view link has a token of its own |

The first three old names still work until you set the new one, but only for the
browser's live view: if you do not use the browser tools, remove them all. Then
restart the service. `/restart` can miss it: a watchdog started by an older version
still passes on what you removed.

While any of the four is set, the bot logs a warning at every start. It also
tells the operator once, in a direct message.

A script or monitor that called `/api/...` on the dashboard's port can use the
[control socket](#scripts-and-monitors-the-control-socket) instead.

## `data/config.json`

| Field | Description |
|---|---|
| `discord.operatorUserId` | You. Always allowed; also receives cron DM fallbacks, decides about [skills from GitHub](../SECURITY.md), and is the only one who can have the bot read every server and DM (`scope: "all"`, from their own DM). **The bot answers nobody until this or `allowedUserIds` is set** |
| `discord.allowedUserIds` | Other people who may use the bot. Each one gets full shell access: see [SECURITY.md](../SECURITY.md) |
| `discord.mentionOnlyGuildIds` | Servers where the bot only answers a direct @mention, also in its own threads. Elsewhere it answers every message of the people above, in all channels it can see. For one channel: `/config answer-all enabled:false` |
| `discord.guestThreads` | Threads where people who are *not* on the allowlist get a limited assistant, see below. Empty = off |
| `discord.guestServers` | Servers where listed members who are *not* on the allowlist can chat with the bot, see below. Empty = off |
| `localLlm.baseUrl`, `localLlm.model` | Local llama.cpp server, called `local` in the list of models |
| `modelServers` | Other model servers a thread can run on, see below |
| `shareThreadsAcrossModels` | `true`: agents find all threads, whichever model server they ran on, and so do voice calls. Default `false`. See [How threads find each other](#how-threads-find-each-other) |
| `modelWindows` | How many tokens a model takes, by id, when the list of your proxy is wrong. See [Long conversations](#long-conversations) |
| `keepMessagesDays` | For how many days the bot keeps old messages in its database, where agents look up what was said before. Default `30`. It is about the bot's own copy only: Discord keeps its messages, and [Claude's records](#how-long-conversations-are-kept) have a setting of their own |
| `mcpServers` | Extra tools for every session, see below |
| `apps` | Programs on this machine that may use the bot, what for, and where. Empty = none. See [The interface for apps](interface.md) |
| `profiles` | What an agent is and may do in a place: without a shell, or in a walled one, and also for people who may not use the bot. Empty = every agent may do everything. See [Profiles](profiles.md) |
| `contexts` | Places that share memory, notes and other threads with each other only, for work that must not mix. Empty = everything is shared. See [Work that must not mix](#work-that-must-not-mix-contexts) |

Ids are strings, in quotes. Edits apply without a restart. So do the keys in `.env` that
`modelServers` and `mcpServers` refer to, and those in the [key box](#keys-keys), but the bot reads everything else in `.env` only when it starts:
after a change there, restart it. An invalid edit is logged and the previous config stays
in use.

### Guest threads (`discord.guestThreads`)

Lets someone you would not give a shell to @mention the bot in one thread: to
report a bug, ask about your project, or hand in a request. They get a small
assistant that sees the last 20 messages of that thread, follows a prompt you
write, and can use only the tools you list. It has no shell, files, web, memory
or access to other conversations. Slash commands and other channels stay closed.

```json
"guestThreads": [
  {
    "threadId": "111111111111111111",
    "userIds": ["100000000000000002"],
    "promptFile": "guests/feedback.md",
    "dailyLimit": 30,
    "tools": [
      {
        "name": "save_feedback",
        "description": "Save one piece of feedback once it is clear.",
        "command": ["/home/bot/scripts/save-feedback"],
        "input": {
          "kind": { "type": "string", "enum": ["bug", "idea"] },
          "summary": { "type": "string", "maxLength": 300 }
        }
      }
    ]
  }
]
```

| Field | Description |
|---|---|
| `threadId` | The one thread or channel this applies to |
| `userIds` | Who may use it there, besides people already on the allowlist |
| `server` | A model server from `modelServers` (or `local`) that answers here instead of the bot's own connection. It must speak the Anthropic API, and it reads what the guests write. When it can't be used, guests get the error notice; nothing is sent anywhere else. It has 5 minutes and at most 8,000 tokens for an answer, thinking included. Not together with `model`: another model of a server is `<server>/<model>` |
| `promptFile` | Your instructions, a path relative to `data/`. Read for every message; without it the bot does not answer |
| `model` | Default: the bot's normal model |
| `effort` | How hard the model thinks: `low`, `medium`, `high`, `xhigh` or `max`. On a model server the nearest one that [its `efforts`](#how-hard-a-servers-model-thinks) has. Default: the API's own, because `/effort` does not count here |
| `dailyLimit` | Messages answered per day in that thread (default: `30`) |
| `buttonCommand` | Program to run when a guest clicks a button or uses a menu, see below (default: none) |
| `notices` | Fixed replies in your guests' language: `limit`, `error`, `noAnswer`, `notYours`, `inputLabel` (default: English) |
| `tools` | Programs the assistant may run (default: none) |

- **A tool is a program with fixed arguments.** The model's values are checked
  against `input` (`string` with `enum`/`maxLength`, or `integer` with
  `min`/`max`; add `"optional": true`) and arrive as one JSON object on stdin.
  Stdout goes back to the model; a non-zero exit is reported as an error. It has
  30 seconds, and gets `GUEST_THREAD_ID`, `GUEST_USER_ID` and `GUEST_MESSAGE_ID`
  but none of the bot's other environment variables.
- **Buttons.** For a question with fixed answers, one of your programs can post a
  message with the bot's token and buttons whose `custom_id` is `guest:<value>`.
  When someone in `userIds` clicks one, `buttonCommand` gets `{"value": "..."}` on
  stdin and the message's id in `GUEST_MESSAGE_ID`. If it succeeds, the buttons
  are locked and its stdout, if any, is posted. A `custom_id` of
  `guest-input:<value>` opens a text box first: the command also gets
  `"text": "..."`, and the buttons stay open. Nobody else's click counts, yours
  included. Buttons keep working after a restart.
- **Menus.** A select menu whose `custom_id` is `guest-select:<value>` works the
  same way: the command also gets `"picked": "..."`, the values of the picked
  options, one per line. Guests can change their pick until they click a button,
  which locks the menu too. The bot leaves the message as it is, so if the text
  depends on the pick, or the pick should show in the locked menu, let your
  program edit the message (mark the picked options as `default`).
- **Everyone is a guest in that thread, you included.** Guests can read what is
  said there, so your own @mention gets the limited assistant too.
- Without `server`, it calls the Anthropic API directly, with `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN` from `.env`. A cloud account is not enough. With `server`, that server
  gets its own key and nothing of yours.

### Guest servers (`discord.guestServers`)

Lets chosen members of one server chat with the bot there, without giving them a
shell. They get an answer wherever and whenever you would, so to everything they
write in the channels the bot can see. `/config answer-all enabled:false`,
`mentionOnlyGuildIds` and `/config toggle` count for them too. In other servers and
in DMs they get nothing.

It can be the server you work in yourself. You and `allowedUserIds` keep full access
there, agents and commands included, in the same channels and threads as the members.

```json
"guestServers": [
  {
    "guildId": "100000000000000020",
    "userIds": ["100000000000000002", "100000000000000003"],
    "promptFile": "guests/chat.md"
  }
]
```

| Field | Description |
|---|---|
| `guildId` | The one server this applies to |
| `userIds` | Who may chat there. Add or remove people here, without a restart |
| `promptFile` | Your instructions, a path relative to `data/`. Read for every answer; without it members get the error notice |
| `model` | Default: the bot's normal model |
| `effort` | How hard the model thinks: `low`, `medium`, `high`, `xhigh` or `max`. On a model server the nearest one that [its `efforts`](#how-hard-a-servers-model-thinks) has. Default: the API's own, because `/effort` does not count here |
| `server` | Who answers members, wherever they write: the name of a [model server](#other-model-servers-modelservers) that speaks Anthropic's API, or `claude` for your own connection. Default: your own connection, and only where your own threads are with Claude too, see below |
| `dailyLimit` | Answers per person and day in that server (default: `30`) |
| `notices` | Fixed replies in your members' language: `limit`, `error`, `noAnswer` (default: English) |

- **It only talks.** A member never reaches an agent: no shell, files, web, memory,
  tools or slash commands. Their messages do not go to an agent that works in the
  same thread, and do not answer its questions. Your own messages still go to the agent.
- It sees the last 20 messages of the thread or channel, as far as the member can read
  them in Discord, so also what your agent wrote there.
- An agent that reads a channel's history sees what members, and other people and apps
  that are not on the allowlist, wrote there. It is marked as untrusted.
- Of a voice message or a file a member sends, it knows only the name.
- In a guest thread the rules of that thread count. Someone in `allowedUserIds`
  has full access, whether they are listed here or not.
- It uses the Anthropic API, or your proxy, with `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN` from `.env`, never a cloud account or Codex, or the model server in
  `server`. When that one cannot be used, members get the error notice, never an answer from
  somebody else.
- **While you work with another model:** without `server`, threads and channels set to a model
  server or to Codex stay silent for members, because an answer would send what was said
  there to somebody else. With `server`, members get their answers there as well, and you keep
  your model. Whoever answers them is then given only what members wrote and what they were
  answered, not what you and your agent said in the same thread. That includes `claude` while
  your agents use a cloud account or `SDK_ANTHROPIC_BASE_URL`. A message that starts with
  `[<server>]` still goes to nobody else.
- A version of the bot from before `server` refuses a config that has it, and then answers nobody.
  Take it out before you go back to one.
- Messages sent while the bot is down are not answered later.

### Other model servers (`modelServers`)

A thread or channel can run on another model server instead of your main one: a
gateway, a hosted provider, or a second machine of yours. It must be able to call tools,
and speak one of these:

| `protocol` | API | Who runs the conversation |
|---|---|---|
| `anthropic` (default) | Anthropic's Messages API, `/v1/messages` | Claude's agent |
| `openai-responses` | OpenAI's Responses API, `/v1/responses`, with streaming | Codex |

Codex has to be installed for the second one, but needs no OpenAI account:
`npm run codex:setup -- --no-login`. For a server that only speaks OpenAI's older Chat
Completions API, put a gateway in front.

**Whoever runs the server sees the whole conversation**, including the files and command
output in it. **They also decide which commands run on the bot's machine:** the model
asks for them, and nothing checks them. Such a command can read every key in `.env`.
Only add a server whose owner you would give a shell to.

```json
"modelServers": {
  "free": {
    "baseUrl": "http://localhost:3001",
    "model": "auto",
    "apiKey": "${FREE_LLM_API_KEY}",
    "contextTokens": 65536,
    "emoji": "🆓",
    "description": "free hosted models, not private"
  },
  "big-box": {
    "baseUrl": "http://gpu-box:8080",
    "model": "my-model",
    "contextTokens": 131072
  },
  "team": {
    "protocol": "openai-responses",
    "baseUrl": "https://gateway.example.com/v1",
    "model": "some-model",
    "apiKey": "${TEAM_GATEWAY_KEY}",
    "contextTokens": 200000
  }
}
```

The name is yours: 2 to 32 lowercase letters, digits or `-`. To use the server:

- **New thread:** `/thread model:free`, or start a message in a channel with `[free]`.
- **Open thread or DM, or all new threads of a channel:** [`/model set name:free`](#choosing-the-model-model-set) there.

None of this needs a restart, also not for a server or key you have just added or changed: a
thread goes by it from your next message on, and one that is working finishes first. When a
server refuses its key, the thread says so: correct the key, then `/stop` and write again.

**Several models on one server** go under `models`. This is [Telnyx](https://developers.telnyx.com/docs/inference/anthropic),
which hosts open models, with its key in `.env` as `TELNYX_API_KEY`:

```json
"modelServers": {
  "telnyx": {
    "baseUrl": "https://api.telnyx.com/v2/ai/anthropic",
    "apiKey": "${TELNYX_API_KEY}",
    "model": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "contextTokens": 1000000,
    "maxOutputTokens": 64000,
    "efforts": ["low", "high", "max"],
    "description": "hosted open models",
    "models": {
      "glm-5.3": { "model": "zai-org/GLM-5.3", "maxOutputTokens": 32000, "efforts": ["low", "medium", "high", "xhigh", "max"] },
      "kimi-k2.6": { "model": "moonshotai/Kimi-K2.6", "contextTokens": 256000, "maxOutputTokens": 32000 }
    }
  }
}
```

`telnyx` is then the first model, and the others are `telnyx/glm-5.3` and `telnyx/kimi-k2.6`,
everywhere a server's name goes: `/model set name:telnyx/glm-5.3`, `[telnyx/kimi-k2.6] …`. A
thread that changes from one to another starts a new conversation with the text of the
thread, as between servers.

**The server's own list** saves you from writing them down. With `modelList` the bot asks the
server which models it has and offers those too, as `<server>/<id>`:

```json
"modelServers": {
  "telnyx": {
    "baseUrl": "https://api.telnyx.com/v2/ai/anthropic",
    "apiKey": "${TELNYX_API_KEY}",
    "model": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "contextTokens": 1000000,
    "maxOutputTokens": 64000,
    "description": "hosted open models",
    "modelList": { "url": "https://api.telnyx.com/v2/ai/models", "ownedBy": "Telnyx" }
  }
}
```

- `"modelList": true` is enough when the list is at the usual place, `/v1/models` at `baseUrl`.
  Telnyx has it elsewhere.
- `ownedBy` offers only the models with that `owned_by` in the list. Telnyx also lists models of
  OpenAI, Anthropic, Google and others, which it only runs with a key of yours for each.
- **Names:** the whole id, such as `/model set name:telnyx/zai-org/GLM-5.3`, or its last part when
  only one model has it: `[telnyx/glm-5.3] …`. Capitals do not matter.
- **Left out:** models that the list describes as something other than text, such as voice
  or images. One that it does not describe is offered.
- **Limits** come from the list. What it does not say is as for the server, and a reply gets at
  most a quarter of what the model can hold. To set them yourself, put the model under `models`.
- **When it asks:** at the start, then when you open the list of models and the last answer is
  more than five minutes old, and before it refuses a name it does not know. If the server
  cannot be asked, the last list stays, also after a restart, and `/logs all:true` says why.
- **A model that the server no longer lists** stops: its threads say so, and go on once you
  choose another one.

| Field | Description |
|---|---|
| `baseUrl`, `model` | Required. A `/v1` at the end of the address may be there or not |
| `models` | More models of the same server, by a short name: up to 32 lowercase letters, digits, dots or `-`. Each has a `model`, and can have its own `contextTokens`, `maxOutputTokens`, `efforts`, `thinkingTokens`, `lean` and `description`. The rest is as for the server |
| `modelList` | Also offer the models the server lists itself, see above. `true`, or an object with `url`, `ownedBy` or both. Default: off |
| `protocol` | See above |
| `apiKey` | Keep the key in `.env` and refer to it as `${NAME}`. Leave the field out if the server needs no key |
| `contextTokens`, `maxOutputTokens` | How much the model can hold and write, in tokens. Default: 32768 and 8192. Codex has no setting for the second |
| `efforts` | The levels of `/effort` that the model takes, see [below](#how-hard-a-servers-model-thinks). Default: nothing is known, and `/effort` does nothing there |
| `thinkingTokens` | Asks the model to think, with at most so many tokens of a reply. At least 1024, and less than `maxOutputTokens`. `0` is off. Default: off |
| `lean` | `true` = short prompt and a few tools, `false` = everything. Default: `true` below 128000 tokens of context, where everything would leave [too little room](#long-conversations) |
| `emoji`, `description` | Shown in Discord. Say in the description when the server is not private |

- **A message that starts with a name in this list never goes to your main model.** In a
  thread or DM that is not on that server, the bot does not pass it on, and tells you how to
  get there. If the server has `models` or a `modelList`, that includes one it does not have, such as
  `[telnyx/typo]`. But a name that is not in the list is plain text, and that message goes
  wherever the others go. Only the start of a message counts, not the `prompt:` of a command.
- **A server that cannot be used is never replaced by your main model.** While its key is
  missing, `/thread` and `/model set` refuse and name the variable, and a thread started with
  `[free]` says what is missing instead of answering. The same goes for a thread whose
  server you remove from the list.
- **This is no wall between conversations.** With the history tools, a conversation on
  another model can read what was said elsewhere in the same Discord server, also what the
  bot did not pass on. The tools that [find threads](#how-threads-find-each-other) leave out
  those that are or were on another server, unless you ask for them or set
  [`shareThreadsAcrossModels`](#how-threads-find-each-other). All models of one entry count as the same server.
- **A scheduled job runs on a server when the thread or channel it posts in does:** use
  a thread on it, such as one opened with `/thread model:free`. A job cannot have a server
  as its `model:`. If one in `jobs.json` does, it fails, and `/cron show` says why.
- **The server is sent its own key, not your Anthropic or OpenAI one.** What you set for the main
  connection stays there: `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_EXTRA_BODY`,
  `CLAUDE_CODE_EXTRA_METADATA`, `ANTHROPIC_UNIX_SOCKET` and switches such as
  `CLAUDE_CODE_USE_BEDROCK`. This is also true for the local model.
- **Discord shows the host of `baseUrl` and nothing else of it.** Where a reply or an error
  quotes the rest or the key, you see `…`. This can miss a key that is quoted in another form, so
  keep keys in `apiKey` wherever the server allows it.
- The footer shows no price, because the bot does not know it.
- **With Codex** the server gets no `/effort`, and Codex's web search is off. `efforts` and
  `thinkingTokens` are not for such a server.
- **Everybody on the allowlist can use a server**, also while Codex itself is on your ChatGPT
  plan. But a bot that has no API key, proxy or cloud account of its own answers only the
  operator, on a server too.
- **A server with `models` or a `modelList` takes every name that starts with its own and a `/`.** If your proxy
  lists models such as `openai/gpt-x`, call the server something else than `openai`.
- A version of the bot from before this setting refuses a config that has it, and then
  answers nobody. Remove `modelServers` before you go back to one. The same goes for `models`, `modelList`, `efforts`
  and `thinkingTokens`.

`localLlm` is one such server. It is always called `local`.

#### How hard a server's model thinks

Every model takes other levels, and some refuse a request with one they do not know. So
`/effort` only works where `efforts` says what the model takes:

- **A level it does not take** is replaced by the next lower one, or by its lowest. With
  `["low", "high", "max"]`, `xhigh` becomes `high`. `/effort` and `/model show` say so.
- **Nothing set** means `high`, or the nearest to it. Without `efforts` it is up to Claude's agent,
  which also says `high` for a model it does not know.
- **`"efforts": []`** sends no level at all, for a server that refuses all of them.
- **The level counts for everything there**, also for subagents and skills that name their own. An
  `effortLevel` in the `.claude/settings.json` of a project never counts on a server: it was
  written for another model.

Some models never think unless a request asks for it in so many words. `thinkingTokens` does:

```json
"thinkingTokens": 16000
```

Replies then take longer and cost more, and whether they get better depends on the model, so try it
with your own work. It counts for every request, those of subagents and summaries too. Other models
of the server have it as well, unless theirs is `0`. On Telnyx, DeepSeek V4.1 Flash thinks only with
it. What it thought is not shown, and counts as part of the reply.

### Extra tools (`mcpServers`)

For tools of your own, or ones that only some channels should have, see [Plugins](plugins.md).

Each entry is an [MCP](https://modelcontextprotocol.io) server that every session
can use: a command to run, or a URL. Keep keys in `.env` and refer to them as
`${NAME}`. A server that refers to an unset variable is skipped, with a warning.

```json
"mcpServers": {
  "notion": {
    "command": "npx",
    "args": ["-y", "@notionhq/notion-mcp-server"],
    "env": { "NOTION_TOKEN": "${NOTION_API_KEY}" },
    "shared": true
  },
  "docs": {
    "type": "http",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer ${DOCS_API_KEY}" }
  }
}
```

By default every session starts its own copy of a command. `"shared": true` runs
one copy for all of them, which starts when it is first needed and stops after
5 minutes without a call. Use it for servers that only pass requests on to an
API. Leave it off for a server that remembers something between calls (a browser,
a current folder), or conversations will get in each other's way. A shared server
offers its tools only, not prompts or resources, and gets just the basic
environment (`PATH`, `HOME` and the like) plus its own `env`.

A change applies to sessions started after it. Lean sessions, on the local model or another
model server, do not get these tools.

## Choosing the model: `/model set`

All models are in one list, whoever runs them. The label says who that is: `opus-5-5 · Claude`,
`gpt-6.1-sol · Codex`, `my-model · big-box`. Claude behind [a proxy](#what-claude-runs-on) is
`opus-5-5 · Claude (proxy)`. Type part of a model or of a name to search it.

| Where you type `/model set name:…` | What it changes |
|---|---|
| In a thread or DM | This conversation, from the next message on |
| In a channel | Its new threads |
| Anywhere, with `where:everywhere` | Everything that has no model of its own |

`name:default` takes the choice for that place back. `name:auto` hands it to the model router,
where that is on.

A thread can also start on a model, with an effort if you like:

- `/thread prompt:… model:… effort:…`
- `[opus] …` or `[opus high] …` at the start of a message in a channel

**It is tried out first.** Before anything changes, the bot asks the new model one short question, over the
same connection and with the same effort and thinking that your conversation would get, and the answer has
to be an OK. If it is not, the reply says what went wrong and everything stays as it was:

```
❌ Nothing changed: **org/Flash · big-box** with high effort did not pass a short test. API Error: 400 …
```

- It takes a few seconds, up to one minute, and up to three on a model server, which may have to load the model first. One that cannot be reached is given up after about half a minute.
- The question is not part of your conversation, leaves no record, and costs next to nothing.
- What has passed within the last hour is not asked again, unless a conversation had an error with that model since.
- Open conversations that get the change at once, or when their agent next starts, count too: with another effort for a channel, each model in its open threads has to take it.
- The same goes for [`/effort`](#cost-and-depth-cache-and-effort), for the model of a `/cron` job, for the two models behind `auto`, and for an
  [app](interface.md) that chooses a model. A new thread on a model of its own (`/thread model:`, `[opus] …`) is not
  tried first: its first answer shows at once whether it works. Neither is what you write into `data/config.json`.

**What happens to the conversation** when you change its model:

- **Another model of the same agent** goes on with the same conversation. Claude changes at once,
  also in the middle of a reply; Codex with the next reply. The new model reads the conversation
  once without the cache, which costs more for a long one.
- **Another agent or model server** cannot read the old one's records. It gets the text of the
  thread instead: your first message and the newest ones, at most about 16,000 tokens, and the git
  state of a project folder. It does not get what the old agent read or ran. While a reply is
  running, the change waits for it. `/interrupt` makes it happen at once.
- **When you change back**, the first agent goes on with its own conversation, and gets what was
  written meanwhile.
- **A conversation that is too long for the new model** is handed over as text too, also between
  two models of one agent.

**Whoever runs the new model gets to read the conversation.** The reply to the command says so
when that changes. That is why only `/model set` in the thread itself does it: a change for a
channel or for everything never moves an open conversation to another agent or server.

A model that the agent refuses changes nothing. `/clear` forgets the conversations of all agents
in the thread, and keeps the choice.

## What Claude runs on

Set one of these in `.env`. If only [Codex](#using-codex) should answer, you need none.

- **An API key:** `ANTHROPIC_API_KEY`.
- **A proxy:** `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. If the proxy asks for
  no token, set any text: Claude does not start without one. Discord then shows its models as
  `Claude (proxy)`.
- **A cloud account**, such as Amazon Bedrock, Google Cloud or Microsoft Foundry: the
  [settings that Claude Code has for it](https://code.claude.com/docs/en/third-party-integrations),
  for example `CLAUDE_CODE_USE_BEDROCK=1` and `AWS_REGION`. It is used even if a key
  or a proxy is set too.

The log says what is in use when the bot starts (`Claude: …`).

**A switch in your shell counts too.** If you use Claude Code at work, your shell may turn
a cloud account on, with `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
`CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_USE_ANTHROPIC_AWS`,
`CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` or `CLAUDE_CODE_USE_MANTLE`. Claude
conversations then go there. If you also set a key or a proxy, the bot says so when it
starts, and `npm run setup` when it is done. If you do not want it, `unset` the variable
in that shell. With `./start.sh`, a line such as `CLAUDE_CODE_USE_BEDROCK=0` in `.env`
works too: there `.env` wins over the shell. With `npm run dev` the shell wins.

With none of them, **the bot answers only the operator**. Everyone else in
`allowedUserIds` is ignored, also in threads on a local model, and the log says
`Ignored allowed user`. The exception is Codex on an API key: then they can use Codex
and local threads. The log says what is missing, unless Codex is set up.

A personal Claude login saved on the machine is not a supported way to run the bot.
Anthropic [does not allow](https://code.claude.com/docs/en/agent-sdk/overview) tools
built on its Agent SDK to offer that without its approval.

**After a change here, stop the bot and start it again** with `./start.sh` or
`sudo systemctl restart discordclaw`. `/restart` can keep the old key, and you go on
paying for it: the watchdog stays running, and one started by an older version
passes its old values on.

## Using Codex

A thread can run on OpenAI's Codex instead of Claude. On the bot's machine:

```bash
npm run codex:setup
```

This installs a fixed Codex version (about 380 MB) under `data/codex` and starts
OpenAI's own sign-in, which shows a code to enter in a browser on any device. It is
separate from any Codex you use yourself. Restart the bot afterwards.

- **ChatGPT plan:** the default. Only the operator can then use Codex threads, and add,
  change or run scheduled jobs. Others on the allowlist can still use Claude threads, if
  Claude has a key, a proxy or a cloud account. This keeps honest people out, not a
  determined one: anyone with a session has a shell on the machine.
- **API key:** `printenv OPENAI_API_KEY | npm run codex:setup -- --api-key`
- **Sign in again:** `npm run codex:setup -- --login`
- **Without OpenAI:** `npm run codex:setup -- --no-login` only installs it, for
  [model servers](#other-model-servers-modelservers) that speak OpenAI's Responses API

**Before you use a ChatGPT plan**, know what OpenAI says about it (December 2026):

- The sign-in used here has "[never been permitted for commercial or hosted
  services](https://learn.chatgpt.com/docs/app-server#auth-endpoints)". Use an API key
  for those.
- Local and open-source apps that were built on it "can continue using it", says the same
  page. OpenAI recommends that they move to its newer
  [Sign in with ChatGPT](https://developers.openai.com/siwc). This bot has not done that yet.
- You may not "[make your account available to anyone
  else](https://openai.com/policies/terms-of-use/)". That is why only the operator can use
  Codex threads then.
- For automation, OpenAI [recommends an API key](https://learn.chatgpt.com/docs/auth/ci-cd-auth).
  Scheduled jobs are automation.

Its models are in [the list](#choosing-the-model-model-set) with all others, and an open
conversation can change to one and back. `codex/default` is the model Codex picks itself.
`[codex] …` starts a thread on that, and `/cron set-model <id> codex/default` gives it to a
scheduled job.

`[codex/gpt-6.1-sol]` always goes to Codex. The short `[gpt-6.1-sol]` needs Codex's model
list, which the bot asks for when it starts. Until it has the list, that prefix is plain
text.

While Codex is not set up, a message that would start a thread with `[codex]` goes to
nobody, and the bot says so. In a DM or an existing thread the prefix is plain text.

`[claude] …` starts a Claude thread when Codex is the default. While Claude has no key,
proxy or cloud account, Codex is the default.

A Codex thread has the same tools, skills, personality, `/fork`, `/interrupt`, `/stop`,
subagent board and plan usage in the footer. The differences:

- The model router does not pick Codex models.
- `/effort` works, `/cache` does not: OpenAI decides itself how long it keeps a
  conversation cached.
- The apps connected to your ChatGPT account (Gmail and so on) are switched off, because
  a session would use them without asking. Add tools with `mcpServers` instead.
- `mcpServers` of type `sse` are left out, because Codex does not support them.
- Your own Codex notes (`~/.codex`) and those in folders above `data/sdk/workspace` are
  not read. Your skills in `~/.agents/skills` are: Codex lists them in every thread and
  has no setting to leave that folder out.
- With an API key the footer shows tokens but no price, because Codex does not report one.
- Codex's own settings go in a `config.toml` in `data/codex/home`.

## Keys: `/keys`

Programs need API keys. The bot keeps them in one place, and agents ask for the ones they lack.

- **When an agent needs one,** it posts a card in its thread. Press **Enter the key**, paste the key into the pop-up, and
  the same work goes on. The agent hears that it is there, and never sees you type it. Nobody is waiting any more after five
  minutes, but the card stays: enter the key whenever you have it, also after a restart, and the thread goes on then.
- **`/keys list`** shows by name which keys there are and what is missing: those in the box, in `.env`, of plugins,
  files in skills that look like keys, and programs that are signed in on the machine.
- **`/keys set name:OPENAI_API_KEY`** adds or replaces one, in a pop-up. `/keys remove` deletes it. No command shows a value.

All of this is for the operator only. What to know:

- **Agents can read the keys they get**, as they can read `.env`. With `for:only the bot` a key is not handed to them, such
  as that of a model server. That keeps it out of their way, and is no wall: they run as the bot's user, and one that goes
  looking finds the file. Where an agent has a [profile](profiles.md) it gets none of them.
- **They are in `data/keys/keys.json`**, in plain text, and only the bot's user can read that file. Encrypting it would keep
  nothing from the agents, because the bot has to open it without you.
- **A key in the box comes before one of the same name in `.env`.** The Discord token and the keys for Claude stay in `.env`.
- **Claude has a new key at once, Codex with its next message.** An agent on Codex tells you so, and goes on when you write
  "continue". An agent whose key you remove starts again before its next message, which ends what it left running in the
  background.
- **Do not paste a key into the chat.** Where an agent has asked for one, the bot does not pass on a message that looks like
  a key. Discord has it all the same, so delete it. At other times the bot cannot know.
- **When Claude runs on a cloud account,** keys of that cloud, such as `AWS_SECRET_ACCESS_KEY`, are refused: Claude would sign
  in with them.
- **When a key was stolen,** delete it at the service. Here it only stops being used.
- **A skill of your own** reads a key from its variable, such as `$OPENAI_API_KEY`, and says in its text which one it needs.
  Then it also works for somebody else, and on another machine.
- An older version of the bot does not know the box, and its agents are without these keys.

## Project folders: `/config set-project`

Each thread normally works in an empty folder of its own. To have the threads of a
channel work on the same project, give the channel a project folder:

| Command | Where new threads in the channel work |
|---|---|
| `/config set-project path:/srv/website` | All in that folder |
| `/config set-project path:/srv/website worktrees:True` | Each in a git worktree of it, on a branch of its own |
| `/config set-project` | All in a new, empty folder that the bot makes for the channel |
| `/config clear-project` | Each in a folder of its own again. The project's files stay |

`path` is a folder on the machine the bot runs on. Without it, a channel that has a
project keeps its folder, and `worktrees` alone switches between the two. Used in a thread, the commands set
the thread's channel. `/config show` says where a channel's new threads, or the thread
you are in, work.

**Which one to pick.** In a shared folder a thread sees at once what another one
changed, and two threads that work at the same time can get in each other's way. With
worktrees they cannot, and you bring the work together with git, as with any branch. A
worktree starts from the last commit in the project folder. What is not committed there
is missing from it, and so are the files git ignores, such as `.env` and installed
packages.

**A conversation stays where it started.** Setting or clearing a project counts for new
threads. `/clear` in an older thread makes it choose again, and `/clear` in the channel
does that for all its threads. A thread that gets the same worktree again finds its
files as they were. `/fork` works in the same shared folder, or gets a worktree of its
own that starts from the last commit in the original's.

**`/fork to:` another channel** takes that channel's project, so you can plan in one
channel and build in another. When both are worktrees of the same repository, the fork
starts from the last commit in the original's. When the other channel has no project, the
folder is chosen as if the fork had stayed. The fork follows the other channel's prompt,
notes, effort and cache time, but stays with the agent and model server that have
the conversation.

**Notes and uploads stay apart.** Every thread keeps its own folder for them. The
project's own notes are loaded too: `CLAUDE.md` by Claude, `AGENTS.md` by Codex, which
takes `CLAUDE.md` when there is none. Notes in the folders above a shared project folder
are left out.

**Only use folders you trust.** With Claude, the hooks in the project's
`.claude/settings.json` run without asking, and so do the servers in its `.mcp.json` and
in those of the folders above it.

### How threads find each other

An agent can look for the other threads of its channel, for example before it starts
something that another one may be working on. Ask for it in your own words: "is another
thread on this?", "find the thread about the login page", "who changed this file?"

| It can | And gets |
|---|---|
| List the threads | Title, link, last message, branch or folder, and whether the agent is busy, waits for an answer or is idle |
| Search what was said | The threads with short excerpts |
| Ask who edited a file | The threads that did in the last 30 days. In worktrees, the same file counts as one |
| Read a thread | What people wrote and how each turn ended, or everything on request |

Agents only look; nothing gets from one thread into another by itself, and they cannot
give each other work.

- **Only the channel, unless you ask for the whole Discord server.** Other servers and DMs
  stay out. Only you, the operator, can search everything, in your own DM with the bot.
- **Threads on another [model server](#other-model-servers-modelservers) are left out, unless you ask
  for them**, because the model that reads them would get what was never sent to it. The agent sees how many were left
  out. If you do not mind which model reads what, put `"shareThreadsAcrossModels": true` in
  `data/config.json`: then none is left out for this reason, and
  [voice calls](#voice-calls) can use them too. The other limits here still apply.
- **A [lean](#other-model-servers-modelservers) session cannot look for threads.** It has only a few tools. Its own
  thread can be found.
- **What `/clear` hides is not found**, neither messages nor edits.
- **Private threads are not found**, except when you ask in a private thread of the same
  channel. An agent that already has the id of one, or reads the history of the whole
  Discord server, can still read it.
- **Only edits made with the agent's edit tools are known**, not those made by a shell
  command, by git or by you.

### Work that must not mix (`contexts`)

All threads normally share one memory and one set of notes, and can find each other. When
you work for several customers, put the threads of each in a context:

```json
"contexts": {
  "blue-cafe": { "places": ["discord:100000000000000010", "discord:100000000000000011"] },
  "red-shop": { "places": ["discord:100000000000000020"] },
  "new-requests": { "places": ["discord:100000000000000030"], "threadsApart": true }
}
```

[An app can keep contexts too](interface.md#keep-your-own-places), for the threads it opens.

`places` are whole servers, channels with their threads, single threads and DMs, each in
one context only. A thread's own entry counts before that of its channel, and that before
the server's. With `threadsApart`, every thread in there is on its own. When it gets a context
to share later, what its agent wrote into its memory goes along.

| An agent in a context | |
|---|---|
| Memory | Has its own, in `data/memory/contexts/<name>/`. It gets neither the shared one nor mem9 |
| Other threads and history | Finds and reads those of its context, in whatever channels, and no others |
| Notes | Is not given `data/sdk/workspace/CLAUDE.md`, nor the notes of a channel that is not all in its context. Codex gets only those of the thread itself |
| Forks and threads that it opens | Stay in the context. A thread cannot be forked into a channel of another one |
| Programs it runs | Find the context in `TH_CONTEXT`, so that a script of yours can keep to it. With `threadsApart` it is `<name>.<id of the thread>`. The programs of every agent without a profile find the thread in `TH_PLACE`, as `discord:<id>` |

- **You still see everything.** Threads outside of any context work as before, and find
  those in one.
- **Channel prompts, `SOUL.md`, skills and their descriptions are for everybody.** Keep
  names of customers out of them.
- **A new setting counts at once for the tools of an agent that is running.** The agent itself is
  ended before its next message, unless it is at work, and the next one goes on with the conversation
  without the shared notes. What was said there stays: use `/clear` when it is about others.
- **Forks from before you set it up** are in no context. List them if they should be.
- **It is no wall.** It keeps out what would get in by itself, and tells the agent not to
  look further. An agent with a shell can still open any file. For people you do not
  trust, use a [profile](profiles.md).
- **`/config show` names the context** of a place, and the app that keeps it.
- **A name is also the folder of the memory.** Use it again for somebody else, and they get
  what is in there. Where threads are apart it is `<name>.<id of the thread>`, since 2027-01-01
  also for a thread or DM that is listed itself: before, that was `<name>`, so rename the folder.
- **Before you go back to an older version, take `contexts` out.** An older bot does not
  know the setting and refuses the file.

**When the folder is missing**, or git cannot make the worktree, the thread says so and
does nothing. It never works in another folder instead.

**Worktrees are never deleted for you**, because they can hold work that is nowhere
else. That includes one for every run of a scheduled job that opens a thread in the
channel. They are in `data/sdk/workspace/sessions/<channel>/threads/<thread>/worktrees/`.
To list and remove them, in the project folder:

```bash
git worktree list
```

```bash
git worktree remove <path>
```

The bot refuses your whole home folder. It also refuses to let threads share the folder
it runs from, or one with that folder in it. For work on the bot itself, use its folder
with `worktrees:True`. In the
[Mac sandbox](mac.md#settings) a project folder has to be in `MAC_SHARE_WRITABLE`.

## Cost and depth: `/cache` and `/effort`

Both can be set for a thread, for a channel (its threads inherit it) or, with
`where:everywhere`, for all sessions. The closest setting wins, `default` clears
that level, and without a value the command shows what applies. Open sessions
switch at once. The local model and other model servers have no cache time, and `/effort` counts
there only if [the server's entry says which levels its model takes](#how-hard-a-servers-model-thinks).
Codex only knows `/effort`.

- **`/cache time:5m|1h`**: how long the API remembers a conversation between two
  messages. After that the whole conversation is billed at the full input price
  again. Writing to the 1-hour cache costs 2x the input price instead of 1.25x,
  so it pays off for conversations with pauses of 5 to 60 minutes, and costs
  more for steady work or pauses longer than an hour. Default: 1 hour, or 5
  minutes with `FORCE_PROMPT_CACHING_5M=1` in `.env`. Scheduled jobs that open
  their own thread, and subagents, use 5 minutes: nobody goes on with those.
- **`/effort level:low|medium|high|xhigh|max`**: how hard the model thinks. Not
  every model has every level, so a new one is [tried out first](#choosing-the-model-model-set). Default: the model's own.

Changing either makes an open session read its conversation once without the cache. A new
effort counts at once in Claude, and from the next reply on in Codex.

What every turn used is kept in `data/discordclaw.db`, scheduled jobs included.
This shows the last week by model:

```bash
sqlite3 -header -column data/discordclaw.db "
  WITH turns AS (
    SELECT created_at, model, cost_usd, input_tokens AS fresh, cache_creation_tokens AS written, cache_read_tokens AS cached FROM messages
    UNION ALL
    SELECT created_at, model, cost_usd, input_tokens, cache_creation_tokens, cache_read_tokens FROM message_history
  )
  SELECT model, COUNT(*) AS turns, ROUND(SUM(cost_usd), 2) AS usd,
         ROUND(100.0 * SUM(cached) / SUM(fresh + written + cached)) AS percent_from_cache
  FROM turns WHERE model IS NOT NULL AND created_at > (unixepoch() - 7 * 86400) * 1000
  GROUP BY model"
```

`cost_usd` is empty where the price is not known: on a plan, a model server or
Codex. Guest threads are not in there.

## Long conversations

When a conversation gets long, the session replaces it with a summary. That keeps
it inside the model's window and keeps messages cheap. Unless you set something else, it
happens at 70% of what the model takes, and at 300,000 tokens at the latest, because every
request sends the whole conversation:

| Model takes | Summarised at | |
|---|---|---|
| 1M | 30% | 300,000 tokens |
| 200K | 70% | 140,000 |
| 128K | 70% | 90,000 |
| 258K, most Codex models | 70% | 181,000 |

**`/autocompact percent:30`** changes that, to 5 to 95 percent of what the model takes. Lower
is cheaper, higher remembers more word for word. Like [`/effort`](#cost-and-depth-cache-and-effort)
it counts for the thread or channel you type it in, or for all with `where:everywhere`. The
closest setting wins, `default` clears that level, and without a value the command shows
what applies. It offers each share with what it comes to in tokens for the model there.

It needs no restart. New threads begin with the new share, and Codex goes by it from the
next message on. Claude takes a small change while it works: 20% to 37% for a 1M model that
began with 30%. For a larger change, an idle thread starts its agent again with the next
message and keeps the whole conversation. A busy one keeps its old limit until it is closed,
after a while without messages or with `/stop`.

**The bot says what applies.** The `📊` line after each answer has how full the
conversation is and when it is summarised, both as a share of the model's window, and
says when a turn had a summary:

    context 120k of 1M (12%) · summarises at 30% · summarised 1×

`/model show` has the same for a conversation, or for new ones in a channel. The log at
the start has the limit for each size of model and each model server, and
`/logs all:true` has every summary.

**There is a lowest limit.** Instructions, tools, the CLAUDE.md files, the summary and
the last tool result are still there after a summary, some 60,000 tokens in all. When
that is most of the limit, the conversation is full again after a few tool calls, and
after three summaries in a row the agent gives up. So whatever you set, the bot goes no
lower than 90,000 tokens, or 9,000 for a lean session on a
[model server](#other-model-servers-modelservers), and no higher than what leaves room for
a reply: 33,000 tokens before the end of the window. When a summary really leaves little
room, the bot says so in the thread, with what to change.

**Model servers** go by their `contextTokens`, the local model by `LOCAL_LLM_CONTEXT`,
with their own `maxOutputTokens` for the reply when that is less than 20,000. Codex goes by
the window it reports once it runs. That is 95% of what the model takes, and at most 258,400
tokens for a model that Codex does not know, also with a larger `contextTokens`.

**Behind a proxy**, the size of a model comes from the proxy's list (`max_input_tokens`).
LiteLLM says 200,000 for a Claude model that it does not know yet. The bot takes that for
1M from Claude 5 on, unless the list has the model in both sizes. When a list is wrong in
another way, or your proxy really takes no more, set the size in `data/config.json`:

```json
"modelWindows": { "anthropic.claude-opus-5-6": 200000 }
```

When the list has one model in two sizes, a conversation keeps the limit of the size it
started with until its agent starts again.

### In tokens, with the CLI's own variables

Two variables of Claude Code in `.env` set the limit in another way. Once one of them
is set, they count wherever nobody has used `/autocompact`:

    (window − 20,000) × percentage

The window is the smaller of `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (tokens, as `200000` or
`200k`; default `400000`, at least `100000`) and what the model takes. The percentage is
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (default `80`). At least 13,000 more tokens stay free,
whatever the percentage. For Codex and model servers only the percentage counts, of
their own window.

| Window, at 80% | 1M model | 200K model | |
|---|---|---|---|
| `400000` | 304,000 | 144,000 | |
| `150000` | 104,000 | 104,000 | Summarised often |
| `100000` | 64,000 | 64,000 | Too little: long turns fail |

The bot does not correct these, but warns at the start when the model for new
conversations has a limit below 90,000 tokens.

To leave it to the agents, set both to `0`. Set both, not one: with only the window at
`0`, a 1M model waits until 784,000 tokens. Claude then summarises a 1M model at 967,000
tokens, or 367,000 behind a proxy, and a 200K one when the API refuses the message. Codex
decides itself.

## How long conversations are kept

| What | How long | To keep it longer |
|---|---|---|
| The bot's copy of what was said, and the questions agents asked with their answers, in `data/discordclaw.db`. Agents look up earlier conversations there | 30 days after it was said, once the session has ended | `keepMessagesDays` in `data/config.json`, such as `3650` for ten years. It counts from the next hourly cleanup on, without a restart |
| Claude's own record of each conversation, with every prompt and tool call, in `~/.claude/projects` | The bot deletes none. But when you run `claude` yourself as the same user, that deletes what is older than 30 days, the bot's conversations too. A thread that goes on after that starts again with the text of the thread | `"cleanupPeriodDays": 3650` in `~/.claude/settings.json` |

A mistake in `data/config.json` never shortens this: the last good version goes on counting, and when there
is none since the start, no messages are deleted. When you add the setting, look into the bot's log for
`[config] Cannot use`, because until the file is right the old number counts. Longer means more disk space:
the messages are small, Claude's records are not.

## The browser

With `BROWSER_ENABLED=1` in `.env` an agent can open web pages in a Chromium of its own, without a
window. It needs Chromium or Chrome on the bot's machine: one that Playwright or Puppeteer has
downloaded, or `BROWSER_BIN`. Each browser starts with an empty profile, so it is signed in nowhere.

The message with the browser's buttons shows what it sees. When a page needs you, for a sign-in or a captcha:

1. **Live view** gives you a link, which only you see. It is valid for 15 minutes and lets whoever has it control the page, so do not pass it on.
2. **Take control**, then click, drag and type in the page. Two fingers scroll on a touch screen.
3. **Hand back**, with a note for the agent if you like. It goes on in the same browser. When you close the live view instead, it gets the page back by itself.

What you type there goes through a process that the agent controls. Sign in only to accounts that you would also give to the agent.

**On your phone, or any other machine,** the link has to lead to the bot's machine, and by default it says
`localhost`. Put an address into `BROWSER_VIEW_URL` that your phone reaches, for example one that
[Tailscale](https://tailscale.com/kb/1312/serve) gives the port of the live view (`tailscale serve 3000`). That way
`BROWSER_VIEW_HOST` can stay at `127.0.0.1`, and nobody else on your network can open the port.

It is a browser and not the desktop: an app that is installed on your computer, or a browser in which you are
signed in, is out of its reach.

## Voice messages

The bot can turn voice messages into text on its own machine, with
[whisper.cpp](https://github.com/ggml-org/whisper.cpp). No key is needed, and no sound leaves the
machine. It is off until you set it up: say yes in `npm run setup`, or run this once:

```bash
npm run transcribe:setup -- small
```

It needs `git`, `cmake`, `make`, a C++ compiler and `ffmpeg`, and says how to install what is missing. It
then builds whisper.cpp in `data/asr`, downloads the model and tries it. The bot uses it from the
next voice message on. To change the model, run it again with another one: the last one counts.

| Model | Languages | |
|---|---|---|
| `tiny.en`, `base.en`, `small.en` | English only. They write down everything as English | From fast to exact. `base.en` is what you get without a name |
| `tiny`, `base`, `small` | About 100 languages | From fast to exact. Take `small` for anything but English |
| `medium`, `large-v3-turbo` | About 100 languages | More exact, and slow without a fast machine |

**To see whether it works:** `/config show` has a line "Voice messages", and so has the log at the
start. When something is missing, both say what, and so does the reply to a voice message of yours.

In `.env`, all optional:

| Variable | Description |
|---|---|
| `WHISPER_CPP_LANG` | The language that is spoken, such as `de`. Default: `auto`, found out for each message |
| `WHISPER_CPP_ALLOWED_LANGS` | With `auto`: a message in a language outside this list, such as `en,zh`, is tried again as the first one |
| `WHISPER_CPP_PROMPT` | A text that shows the spelling and punctuation you want, such as names |
| `WHISPER_CPP_THREADS` | Default: 4 |
| `WHISPER_CPP_MODEL`, `WHISPER_CPP_BIN` | Another model file, or another `whisper-cli`, than those in `data/asr` |
| `WHISPER_CPP_VAD`, `WHISPER_CPP_VAD_MODEL` | `0` turns off splitting at silences. The second is the file of the model for that |

## Voice calls

Join a voice channel and the bot comes too, as your secretary. Ask it what is going on in the threads,
have it start new ones, pass messages on, or stop one. The agents in the threads do the work. It tells
you when a thread it gave work to is done or has a question. You can interrupt it at any time.

It starts with your `SOUL.md`, the channels and their projects, and the threads of the last day. It can also
count the open threads of the server, and search the bot's memory.

1. Create an API key at [Boson AI](https://www.boson.ai/workspace/api-key), and claim the trial credit there. Calls fail without credit.
2. Run `/voice setup` in Discord and paste the key into the pop-up. The bot tries it out, saves it, and calls work at once. Only the operator can do this. The key is kept in `data/voice/auth.json`. As with `.env`, other users of the machine cannot read it, but the agents can.
3. The bot needs the permissions Connect and Speak. If you added it before it asked for them, give them to its role.

- It comes by itself only for the operator (`discord.operatorUserId`), and leaves when they do. Others who may use the bot call it with `/voice join`. `/voice leave` sends it away. To turn all of it off, send `/voice setup` with an empty field.
- You can also give the key as `BOSON_API_KEY`, with [`/keys set`](#keys-keys) or in `.env`. The one from `/voice setup` comes first.
- It does not come by itself to the AFK channel, stage channels, or servers in `discord.mentionOnlyGuildIds`.
- It hears only the person it came for, but everybody in the channel hears what it says. It leaves out private threads, and threads that person cannot see.
- Threads on a [model server](#other-model-servers-modelservers) of your own stay out of it too, because what it reads goes to Boson. Use those in writing, or set [`shareThreadsAcrossModels`](#how-threads-find-each-other).
- What you say goes to Boson, whose Higgs Realtime model answers. So do `SOUL.md`, the names of channels, projects and recent threads, and what it reads in threads and memory for you. What it finds in memory is said aloud, so mind who else is in the channel.
- New threads go to the channel you name, or else to the one used last. With `/voice join`, to the one you typed it in.
- Name a model for a new thread if you like ("use Opus"). Otherwise it picks one for the task: Haiku for small things, Sonnet for everyday work, Opus for hard work. It leaves that alone where a model is set, for the channel or everywhere, and when the router picks (`/model set name:auto`).
- **A message to somebody in a channel:** "Tell Alex in general that the release is out." It looks the person up by name and asks when several fit, reads channel, name and message back to you, and sends it only after you have answered. The message mentions that one person, and says that it is from you and was spoken. It goes only to channels where both you and the bot can write.
- **More tools during a call:** "Add the calendar tools." The operator can bring in [plugins](plugins.md) that are on for the voice channel (`/plugins` in its chat, or everywhere), ask which there are, and take them out again. None is there from the start, because what a tool answers goes to Boson and is said aloud. They stay until the call ends. Plugins with an MCP server of their own cannot be used this way.
- There is one call per server. It needs Node 22.12 or newer; on an older one the rest of the bot works as before.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | Discord bot token |
| `ANTHROPIC_API_KEY` | Yes* | Anthropic API key |
| `ANTHROPIC_BASE_URL` | No | Proxy URL (overrides default API endpoint) |
| `ANTHROPIC_AUTH_TOKEN` | No | Auth token for proxy (used instead of API key) |
| `CLAUDE_CODE_USE_BEDROCK` and similar | No | Use a cloud account. See [What Claude runs on](#what-claude-runs-on) |
| `CODEX_BIN` | No | Your own copy of Codex, instead of the one `npm run codex:setup` installs. The bot expects one version, and says at boot when your copy is another |
| `ANTHROPIC_MODEL` | No | Fallback model name (default: `claude-opus-5-5`, or `anthropic.claude-opus-5-5` behind a proxy). A `/model set` choice takes precedence. |
| `BOSON_API_KEY` | No | Turns on voice calls, like `/voice setup`, whose key comes first. See [Voice calls](#voice-calls) |
| `BROWSER_ENABLED` | No | `1` gives sessions the `browser_*` tools (default: off). Needs Chromium; `BROWSER_BIN` sets its path |
| `BROWSER_VIEW_HOST` | No | Address the browser's live view listens on (default: `127.0.0.1`, this machine only) |
| `BROWSER_VIEW_PORT` | No | Its port (default: `3000`) |
| `BROWSER_VIEW_URL` | No | Address to put in live-view links, when they are opened from another machine |
| `SESSION_TTL_HOURS` | No | Session expiry (default: `24`) |
| `DISCORD_WEBHOOK_URL` | No | Webhook for `start.sh` notifications (deploys, crashes) |
| `MAC_SHARE_READONLY`, `MAC_SHARE_WRITABLE` | No | Folders the bot may use when it runs in the Mac sandbox. See [Hosting on a Mac](mac.md#settings) |
| `MAC_HELPER_COMMAND`, `MAC_HELPER_URL` | No | A command to run next to that sandbox, and an address that answers when it is ready |
| `DISCORDCLAW_DATA_DIR` | No | Where all runtime state lives (default: `data/` in the checkout). `/restart` does not apply a change; stop the bot and start it again |
| `DISCORDCLAW_CONFIG` | No | Path to the deployment config (default: `config.json` in the data directory) |
| `OPERATOR_USER_ID`, `ALLOWED_USER_IDS`, `MENTION_ONLY_GUILD_IDS` | No | Override the matching fields in `data/config.json` |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | No | Claude Code's own way to say when a conversation is summarised, in place of the bot's. See [In tokens](#in-tokens-with-the-clis-own-variables) |
| `SDK_IDLE_MS` | No | Session idle timeout before teardown (default: `1800000` = 30 min) |
| `SDK_TURN_TIMEOUT_MS` | No | Interrupt a turn that runs longer than this (default: `900000` = 15 min) |
| `SDK_TURN_MAX_COST_USD` | No | Soft cost cap per turn — over it, the usage footer says so. `0` (default) disables the warning |
| `SDK_ATTACHMENT_MAX_BYTES` | No | Per-file cap on attachments downloaded into the session inbox (default: `26214400` = 25 MB) |
| `SDK_INBOX_MAX_AGE_MS` | No | How long downloaded attachments are kept before pruning (default: `86400000` = 24 h) |
| `SDK_ANTHROPIC_API_KEY` | No | Opt into API-key auth for sessions (overrides inherited model auth) |
| `SDK_ANTHROPIC_MODEL` | No | Default model for sessions, used as written even if the model list does not have it. A `/model set` choice takes precedence |
| `SDK_ANTHROPIC_BASE_URL` | No | Alternate Anthropic-compatible endpoint for sessions (e.g. a local gateway) |

*Or `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`, or a cloud account, or none of them if you only use Codex. See [What Claude runs on](#what-claude-runs-on).

## Scripts and monitors: the control socket

While it runs, the bot listens on `data/control.sock` (in `DISCORDCLAW_DATA_DIR`,
if that is set). It is plain HTTP over a unix socket: no port and no password,
because only the user the bot runs as can open the file.

A health check, which fails when the bot is not running or not connected:

```bash
curl -sf --unix-socket data/control.sock http://bot/health
```

Changing a scheduled task in place: find its id, then send what should change.

```bash
curl -s --unix-socket data/control.sock http://bot/cron
curl -s --unix-socket data/control.sock -X PUT http://bot/cron/JOB_ID \
  -d '{"schedule": {"type": "cron", "expression": "0 9 * * 1-5", "tz": "Europe/Paris"}}'
```

The other fields are `name`, `description`, `enabled`, `payload`, `delivery`,
`deleteAfterRun` and `timeoutMs`. Each one you send replaces the old value as a
whole, and the rest stays. The answer is the changed task, or an error that says
what is wrong with it.

To let a program wake an agent when something needs doing, post messages or ask people with buttons, use
[the interface for apps](interface.md).
