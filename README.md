<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" width="520" alt="Threads Harness">
  </picture>
</p>

# Threads Harness

A self-hosted Discord agent powered by Claude. Talk to it in a channel or DM, and
it works on your machine: runs commands, edits files, browses the web, remembers
things and runs scheduled tasks.

**Homepage:** https://threads-harness.dev · **What's new:** [CHANGELOG.md](CHANGELOG.md)

> [!WARNING]
> **Everyone you allow to use this bot gets full shell access to the machine it
> runs on**, including every key in `.env`. There is no permission prompt, and by
> default no sandbox. Read [SECURITY.md](SECURITY.md) first, and run it somewhere
> you can afford to lose.

## What it does

- 🧵 **One thread, one session.** Every conversation gets its own thread and context, and survives restarts.
- ↩️ **Steer it mid-task.** Send another message while it works and it adapts.
- 🧠 **Memory.** Markdown notes with full-text search, plus optional mem9 cloud memory.
- 📦 **Skills.** Comes with a few for Discord. Drop your own `SKILL.md` folder into `data/skills/`, or install one from GitHub.
- 🧩 **Plugins.** Tools and skills in one folder, switched on per channel with their settings. One can also look for work by itself and wake an agent. [Get them from GitHub](docs/plugins.md#from-github), or [write](docs/plugins.md#write-one) and [publish](docs/plugins.md#publish-it) your own, in any language.
- ⏰ **Scheduled tasks.** Cron jobs that run the agent and post the result.
- 🌐 **Browser (optional).** Drives a headless Chromium you can watch live and take over.
- 🎤 **Voice messages (optional).** Transcribed on your machine with whisper.cpp.
- 🧭 **Model choice.** Claude, Codex, a local llama.cpp server or other model servers, for everything, for a channel or for one thread. [Change it in the middle of a conversation](docs/configuration.md#choosing-the-model-model-set), also to another agent.

## Quick start

You need **Node.js 20+**, **git**, an **Anthropic API key** (or
[a proxy or a cloud account](docs/configuration.md#what-claude-runs-on), or
[Codex](docs/configuration.md#using-codex)), and Linux or macOS.
[Run it permanently](#run-it-permanently) says what is different on a Mac. Other systems
are untested.

### 1. Get the code

```bash
git clone https://github.com/NaichuanZhang/threads-harness.git
cd threads-harness
npm install
```

### 2. Set it up

```bash
npm run setup
```

It walks you through creating a Discord bot, checks your bot token and Anthropic
key, finds your Discord user id, gives you the link that adds the bot to your
server, and writes the two config files. Stop and run it again at any time.

**Codex** works next to Claude or without it, on a ChatGPT plan or an OpenAI key: see
[Using Codex](docs/configuration.md#using-codex). For Codex alone, type `skip` when it
asks for the Anthropic key.

Secrets go in `.env`, or later in `/keys`; who and where go in `data/config.json`. Neither is tracked
by git. All settings, and how to do this by hand:
[docs/configuration.md](docs/configuration.md).

### 3. Run it

```bash
npm run dev
```

Write in a channel the bot can see, and it answers in a new thread. Or send it a DM.

**If it stays silent:** look at the output. `Ignored message from non-allowlisted
user` shows the id you wrote from: run `npm run setup` again to make it the
operator. `Ignored allowed user` means the bot has no API key, proxy or cloud
account, and answers only the operator until you
[set one](docs/configuration.md#what-claude-runs-on). A `[config]` line means
`data/config.json` has a mistake.

## Make it yours

- **Personality:** edit `data/SOUL.md`, or send a new one with `/soul file:`.
- **Only when mentioned:** the bot answers everything you write in the channels it can see. `/config answer-all enabled:false` makes it wait for a mention in one channel, and [`mentionOnlyGuildIds`](docs/configuration.md#dataconfigjson) in a whole server.
- **A channel per project:** `/config set-project` lets the threads of a channel [work in one folder](docs/configuration.md#project-folders-config-set-project), or each in a git worktree of it. The agents can [find the other threads](docs/configuration.md#how-threads-find-each-other), and see who edited a file.
- **Skills:** add folders to `data/skills/`, or use `/skills add-github`, which shows you what is in one before it installs that very commit. Those in `skills/` come with the bot: `/skills disable` switches one off, and your own skill of the same name replaces it.
- **Plugins:** `/plugins` switches on tools and skills for a channel and asks for their settings. [ci-watch](plugins/ci-watch), which reads failed builds on GitHub Actions and can wake an agent for one, comes with the bot. `/plugins add from:<address>` gets one from GitHub, which nobody has reviewed: you see its commit and what it runs before you turn it on. [Your own](docs/plugins.md) is a folder with a `plugin.json` and a program in any language.
- **More tools:** add MCP servers under `mcpServers` in `data/config.json`.
- **Apps:** a program on the same machine can [wake an agent](docs/interface.md) and ask again until the work is done. It can also follow a thread, post there, ask with buttons, and open threads, keep them in order and keep them open. List it under `apps` in `data/config.json`.
- **An agent for others:** a [profile](docs/profiles.md) gives the agent in one channel only what it needs, without a shell or in a walled one. Then people who may not use the bot can talk to it.
- **More models:** add [model servers](docs/configuration.md#other-model-servers-modelservers) under `modelServers` in `data/config.json`, with Anthropic's or OpenAI's API. Whoever runs one sees the whole conversation and decides which commands run on the bot's machine.
- **Browser:** install Chromium and set `BROWSER_ENABLED=1` in `.env`. It is a plain headless browser and does not hide that from websites.
- **Voice messages:** say yes in `npm run setup`, or run `npm run transcribe:setup -- small` once. [How to choose the model](docs/configuration.md#voice-messages).
- **Automatic model choice:** `/model set name:auto where:everywhere` uses a cheaper model for everyday requests. It looks for English keywords.
- **Code:** fork the repo and clone your fork instead, so `start.sh` pulls your version.

## Commands

| Command | What it does |
|---|---|
| `/thread` | Start a thread on a model and effort you choose |
| Right-click a message → **Apps** → **Ask about this message** | Hand any message to the bot, whoever wrote it, with a question about it |
| `/btw` | Ask a side question while the bot works. A copy of the conversation answers it, and the work goes on |
| `/voice join`, `/voice leave` | Talk with the bot in your voice channel. It looks after the threads for you, and joins the operator by itself. Needs a [Boson AI key](docs/configuration.md#voice-calls), which `/voice setup` takes |
| `/fork` | Copy this thread's conversation into a new thread and carry on there with your next message, or `-` to write it there. `to:` puts it in another channel |
| `/model set` | Change the model of this conversation, of a channel's new threads, or everywhere |
| `/model show` | Show model, effort, cost and cache time (in a channel: the defaults) |
| `/interrupt` | Stop the current turn, keep the context |
| `/stop`, `/stopall` | End the sessions here, or everywhere |
| `/clear` | Forget this conversation; in a channel, its threads too |
| `/wakes` | What [apps](docs/interface.md) and [plugins](docs/plugins.md#let-it-wake-an-agent) say is open, with Pause and Go on. Also after you stopped an agent they woke |
| `/cache` | Keep conversations cached for 5 minutes or 1 hour between messages |
| `/effort` | How hard the model thinks |
| `/autocompact` | How full a conversation gets before it is summarised, in percent of what the model takes |
| `/skills`, `/cron` | Manage skills and scheduled tasks |
| `/keys` | Which [API keys](docs/configuration.md#keys-keys) there are and what is missing, by name. Add, replace or remove one in a pop-up. An agent that needs a key asks for it in its thread. For the operator only |
| `/plugins` | Get [plugins](docs/plugins.md) from GitHub, switch them on, say where, and give them their settings. For the operator only |
| `/config`, `/soul` | Channel settings (`/config show` lists every setting of the place, model and tuning included) and personality |
| `/ping`, `/logs` | Status and recent errors |
| `/restart` | Update and restart the bot |

**Ask something while the bot works:** end your message with `. btw`, or put `btw` on its last line. A
copy of the conversation answers as a reply, and the work goes on without seeing either. Reply to the
answer to ask more. The copy can use the same tools, but is told to change nothing unless you ask for
it. End a message with `. fork` instead to go on in a new thread.

## Run it permanently

```bash
./start.sh
```

This pulls the latest code, installs dependencies if needed, builds, and starts a watchdog that
restarts the bot if it crashes or stops responding.

**On Linux**, to start it at boot with systemd, run this from the repo as the user
the bot should run as:

```bash
bash scripts/render-service.sh | sudo tee /etc/systemd/system/discordclaw.service
sudo systemctl daemon-reload && sudo systemctl enable --now discordclaw
journalctl -u discordclaw -f
```

**On a Mac**, follow [Hosting on a Mac](docs/mac.md) instead. `npm run start:mac` runs the
same watchdog and hides your home folder from the bot, and the guide shows how to start
it when you log in. `./start.sh` works too, without that protection. Either way, leave
the terminal window open: closing it stops the bot.

While the watchdog runs, a Mac on AC power does not go to sleep by itself. A laptop still
sleeps on battery, and with its lid closed unless it has both power and an external
display. The bot is offline until it wakes up.

The project was called Discordclaw before release. The service, the database file
and the `DISCORDCLAW_*` variables keep that name so existing installs keep working.

To pull in upstream changes:

```bash
git remote add upstream https://github.com/NaichuanZhang/threads-harness.git
git fetch upstream && git merge upstream/main
```

## Learn more

- [Configuration](docs/configuration.md): every setting
- [The interface for apps](docs/interface.md): let your own programs wake an agent, post, and ask with buttons
- [Profiles](docs/profiles.md): agents that can do only what you list
- [Hosting on a Mac](docs/mac.md): in a sandbox that hides your home folder
- [LiteLLM](docs/litellm.md): Claude through your own cloud account, such as Amazon Bedrock
- [Architecture](docs/architecture.md): how it works, with diagrams
- [Contributing](CONTRIBUTING.md) and [agent rules](AGENTS.md)
- [Security](SECURITY.md): the risks, and how to report a problem

## License

[MIT](LICENSE). Threads Harness began as a simplified take on
[openclaw](https://github.com/openclaw/openclaw); see [NOTICE.md](NOTICE.md). It
depends on the Claude Agent SDK, which is covered by Anthropic's own terms.
