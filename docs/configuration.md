# Configuration

Two files, both gitignored. `npm run setup` creates them, and can be run again to
change the bot token, the operator or the Anthropic key:

- **`data/config.json`** says who and where: the operator, allowed users,
  servers and local LLM host. Copy `config.example.json`.
- **`.env`** holds secrets and runtime tuning. Copy `.env.example`, which also
  lists the less common settings (model router, browser, whisper.cpp).

## Setting it up by hand

What `npm run setup` does, step by step:

1. Create an application in the [Discord developer portal](https://discord.com/developers/applications).
2. **Bot** page: turn on **Message Content Intent**, and copy the token.
3. **OAuth2 → URL Generator**: pick the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Embed Links, Send Messages in Threads, Create Public Threads, Manage Threads, Read Message History, Add Reactions and Attach Files. Open the URL and add the bot to your server.
4. Copy the templates:

   ```bash
   cp .env.example .env
   mkdir -p data && cp config.example.json data/config.json
   ```

5. In `.env`, set `DISCORD_BOT_TOKEN` and `ANTHROPIC_API_KEY`. For a proxy, remove the `ANTHROPIC_API_KEY` line and set `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. For your own Claude subscription, see [Signing in to Claude](#signing-in-to-claude).
6. In `data/config.json`, replace the example `discord.operatorUserId` with your own Discord user id, in quotes. To find it, turn on Developer Mode in Discord, right-click your name and choose **Copy User ID**.

## `data/config.json`

| Field | Description |
|---|---|
| `discord.operatorUserId` | You. Always allowed; also receives cron DM fallbacks, and is the only one who can have the bot read every server and DM (`scope: "all"`, from their own DM). **The bot answers nobody until this or `allowedUserIds` is set** |
| `discord.allowedUserIds` | Other people who may use the bot. Each one gets full shell access: see [SECURITY.md](../SECURITY.md) |
| `discord.mentionOnlyGuildIds` | Servers where the bot only answers a direct @mention |
| `discord.guestThreads` | Threads where people who are *not* on the allowlist get a limited assistant, see below. Empty = off |
| `localLlm.baseUrl`, `localLlm.model` | Local llama.cpp server used by `/local` |
| `mcpServers` | Extra tools for every session, see below |

Ids are strings, in quotes. Edits apply without a restart. An invalid edit is logged and the previous config stays in use.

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
| `promptFile` | Your instructions, a path relative to `data/`. Read for every message; without it the bot does not answer |
| `model` | Default: the bot's normal model |
| `dailyLimit` | Messages answered per day in that thread (default: `30`) |
| `buttonCommand` | Program to run when a guest clicks a button, see below (default: none) |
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
- **Everyone is a guest in that thread, you included.** Guests can read what is
  said there, so your own @mention gets the limited assistant too.
- It calls the Anthropic API directly, with `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN` from `.env`.

### Extra tools (`mcpServers`)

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

A change applies to sessions started after it. Lean local-model sessions do not
get these servers.

## Signing in to Claude

Set one of these in `.env`. If several are set, the first one listed wins.

1. **An API key or a proxy:** `ANTHROPIC_API_KEY`, or `ANTHROPIC_BASE_URL` with
   `ANTHROPIC_AUTH_TOKEN`. Billed per token. Needed if anyone besides you uses the bot.
2. **Your own Claude subscription:** run Anthropic's own sign-in and put the token
   it prints in `.env`:

   ```bash
   npx @anthropic-ai/claude-code setup-token
   ```

   ```bash
   CLAUDE_CODE_OAUTH_TOKEN=<the token>
   ```

   Leave `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` empty, or
   they are used and billed instead. `npm run setup` can remove them for you once the
   token is there. The token lasts a year. Treat it like a password.

**Before you use a subscription:** Anthropic
[recommends API keys](https://code.claude.com/docs/en/legal-and-compliance) for tools
built on its Agent SDK, and a plan is for one person's ordinary use. Whether a
self-hosted bot counts is between you and Anthropic.

On a subscription:

- **Only the operator can use it.** Everyone else in `allowedUserIds` is ignored, unless
  Codex runs on an API key: then they can use Codex threads. The same goes when neither
  a key nor a token is set.
- **Guest threads do not work.** They need an API key.
- The usage footer shows how much of your plan is used instead of a price, and
  `SDK_TURN_MAX_COST_USD` has no effect.
- `/model set` lists the models your plan offers.
- When the plan runs out, the bot says when it resets. Scheduled jobs use the plan
  too, including ones other people added earlier.

The log says which sign-in is in use when the bot starts (`Claude: …`).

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
  Claude runs on an API key. This keeps honest people out, not a determined one: anyone
  with a session has a shell on the machine.
- **API key:** `printenv OPENAI_API_KEY | npm run codex:setup -- --api-key`
- **Sign in again:** `npm run codex:setup -- --login`

OpenAI does not allow this sign-in for commercial or hosted services, and recommends
[Sign in with ChatGPT](https://developers.openai.com/siwc) for apps you offer to others.

Then choose it like any other model:

| | |
|---|---|
| One thread | Start it with `[codex] …` or `[gpt-6.1-sol] …`, or use `/thread model:` |
| Every new conversation | `/model set name:codex/default`, or a `codex/…` id from the list |
| A scheduled job | `/cron set-model <id> codex/default` |

`[codex/gpt-6.1-sol]` always goes to Codex. The short `[gpt-6.1-sol]` needs Codex's model
list, which the bot asks for when it starts. Until it has the list, that prefix is plain
text.

While Codex is not set up, a message that would start a thread with `[codex]` goes to
nobody, and the bot says so. In a DM or an existing thread the prefix is plain text.

`[claude] …` starts a Claude thread when Codex is the default. If neither a key nor a
token for Claude is in `.env`, Codex is the default.

A Codex thread has the same tools, skills, personality, `/fork`, `/interrupt`, `/stop`,
subagent board and plan usage in the footer. The differences:

- A conversation stays with the agent it started with. Moving it to the other one starts
  over.
- The model router does not pick Codex models.
- `/effort` works, `/cache` does not: OpenAI decides itself how long it keeps a
  conversation cached.
- The apps connected to your ChatGPT account (Gmail and so on) are switched off, because
  a session would use them without asking. Add tools with `mcpServers` instead.
- `mcpServers` of type `sse` are left out, because Codex does not support them.
- With an API key the footer shows tokens but no price, because Codex does not report one.
- Codex's own settings go in a `config.toml` in `data/codex/home`.

## Cost and depth: `/cache` and `/effort`

Both can be set for a thread, for a channel (its threads inherit it) or, with
`where:everywhere`, for all sessions. The closest setting wins, `default` clears
that level, and without a value the command shows what applies. Open sessions
switch at once. Local models are not affected, and Codex only knows `/effort`.

- **`/cache time:5m|1h`**: how long the API remembers a conversation between two
  messages. After that the whole conversation is billed at the full input price
  again. Writing to the 1-hour cache costs 2x the input price instead of 1.25x,
  so it pays off for conversations with pauses of 5 to 60 minutes, and costs
  more for steady work or pauses longer than an hour. Default: 5 minutes, or 1
  hour with `ENABLE_PROMPT_CACHING_1H=1` in `.env` or on a Claude subscription.
- **`/effort level:low|medium|high|xhigh|max`**: how hard the model thinks. Not
  every model has every level. Default: the model's own.

Changing either makes an open session reload its conversation once.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | Discord bot token |
| `ANTHROPIC_API_KEY` | Yes* | Anthropic API key |
| `CLAUDE_CODE_OAUTH_TOKEN` | Yes* | Token for your own Claude subscription, from `claude setup-token` |
| `ANTHROPIC_BASE_URL` | No | Proxy URL (overrides default API endpoint) |
| `ANTHROPIC_AUTH_TOKEN` | No | Auth token for proxy (used instead of API key) |
| `CODEX_BIN` | No | Your own copy of Codex, instead of the one `npm run codex:setup` installs. The bot expects one version, and says at boot when your copy is another |
| `ANTHROPIC_MODEL` | No | Fallback model name (default: `claude-opus-5-5`, or `anthropic.claude-opus-5-5` behind a proxy). A `/model` selection is stored in the DB and takes precedence. |
| `BROWSER_ENABLED` | No | `1` gives sessions the `browser_*` tools (default: off). Needs Chromium; `BROWSER_BIN` sets its path |
| `BROWSER_VIEW_HOST` | No | Address the browser's live view listens on (default: `127.0.0.1`, this machine only) |
| `BROWSER_VIEW_PORT` | No | Its port (default: `3000`) |
| `BROWSER_VIEW_URL` | No | Address to put in live-view links, when they are opened from another machine |
| `SESSION_TTL_HOURS` | No | Session expiry (default: `24`) |
| `DISCORD_WEBHOOK_URL` | No | Webhook for `start.sh` notifications (deploys, crashes) |
| `DISCORDCLAW_DATA_DIR` | No | Where all runtime state lives (default: `data/` in the checkout) |
| `DISCORDCLAW_CONFIG` | No | Path to the deployment config (default: `config.json` in the data directory) |
| `OPERATOR_USER_ID`, `ALLOWED_USER_IDS`, `MENTION_ONLY_GUILD_IDS` | No | Override the matching fields in `data/config.json` |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | No | Summarise a conversation once it fills this percentage of the context window (default: `80`) |
| `SDK_IDLE_MS` | No | Session idle timeout before teardown (default: `1800000` = 30 min) |
| `SDK_TURN_TIMEOUT_MS` | No | Interrupt a turn that runs longer than this (default: `900000` = 15 min) |
| `SDK_TURN_MAX_COST_USD` | No | Soft cost cap per turn — over it, the usage footer says so. `0` (default) disables the warning |
| `SDK_ATTACHMENT_MAX_BYTES` | No | Per-file cap on attachments downloaded into the session inbox (default: `26214400` = 25 MB) |
| `SDK_INBOX_MAX_AGE_MS` | No | How long downloaded attachments are kept before pruning (default: `86400000` = 24 h) |
| `SDK_ANTHROPIC_API_KEY` | No | Opt into API-key auth for sessions (overrides inherited model auth) |
| `SDK_ANTHROPIC_MODEL` | No | Default model for sessions, used as written even if the model list does not have it. A `/model` selection takes precedence |
| `SDK_ANTHROPIC_BASE_URL` | No | Alternate Anthropic-compatible endpoint for sessions (e.g. a local gateway) |

*One of `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN` is required, unless you only use Codex.
