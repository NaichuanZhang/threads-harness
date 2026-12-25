<p align="center">
  <img src="assets/logo.svg" width="256" alt="Threads Harness">
</p>

# Threads Harness

A self-hosted Discord agent powered by Claude. Talk to it in a channel or DM, and
it works on your machine: runs commands, edits files, browses the web, remembers
things and runs scheduled tasks.

> [!WARNING]
> **Everyone you allow to use this bot gets full shell access to the machine it
> runs on**, including every key in `.env`. There is no sandbox and no permission
> prompt. Read [SECURITY.md](SECURITY.md) first, and run it somewhere you can
> afford to lose.

## What it does

- 🧵 **One thread, one session.** Every conversation gets its own thread and context, and survives restarts.
- ↩️ **Steer it mid-task.** Send another message while it works and it adapts.
- 🧠 **Memory.** Markdown notes with full-text search, plus optional mem9 cloud memory.
- 📦 **Skills.** Drop a `SKILL.md` folder into `data/skills/`, or install one from GitHub.
- ⏰ **Scheduled tasks.** Cron jobs that run the agent and post the result.
- 🌐 **Browser (optional).** Drives a headless Chromium you can watch live and take over.
- 🎤 **Voice messages (optional).** Transcribed on your machine with whisper.cpp.
- 🧭 **Model choice.** One model, one per thread, or automatic. Can use a local llama.cpp server.
- 📊 **Dashboard.** Sessions, memory, cron, skills and logs in the browser.

## Quick start

You need **Node.js 20+**, **git**, an **Anthropic API key** (or a compatible
proxy), and Linux. Other systems are untested.

### 1. Get the code

```bash
git clone https://github.com/NaichuanZhang/threads-harness.git
cd threads-harness
npm install
```

### 2. Create a Discord bot

1. Open the [Discord developer portal](https://discord.com/developers/applications) and create an application.
2. **Bot** tab: copy the token, and enable **Message Content Intent**.
3. **OAuth2 → URL Generator**: pick the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Embed Links, Send Messages in Threads, Create Public Threads, Manage Threads, Read Message History, Add Reactions and Attach Files.
4. Open the generated URL and add the bot to your server.

### 3. Configure it

```bash
cp .env.example .env
mkdir -p data && cp config.example.json data/config.json
```

- In **`.env`**, set `DISCORD_BOT_TOKEN` and `ANTHROPIC_API_KEY`, and set `GATEWAY_TOKEN` to the output of `openssl rand -hex 32`.
- In **`data/config.json`**, set `discord.operatorUserId` to your own Discord user id, in quotes. To find it, turn on Developer Mode in Discord, right-click your name and choose **Copy User ID**. The bot ignores everyone until you do.

Secrets go in `.env`; who and where go in `data/config.json`. Neither is tracked
by git. All settings: [docs/configuration.md](docs/configuration.md).

### 4. Run it

```bash
npm run build:ui
npm run dev
```

@mention the bot in a channel, or DM it. The dashboard is at `http://localhost:3000`,
on this machine only unless you set `GATEWAY_HOST`.

**If it stays silent:** look for `[config]` lines in the output (a missing or wrong
operator id), and check that Message Content Intent is on.

## Make it yours

- **Personality:** edit `data/SOUL.md`. It reloads on save.
- **Skills:** add folders to `data/skills/`, or use `/skills add-github`.
- **More models:** add model servers under `modelServers` in `data/config.json`
  ([how](docs/configuration.md#other-models-modelservers)).
- **More tools:** add MCP servers under `mcpServers` in `data/config.json`.
- **Browser:** install Chromium and set `BROWSER_ENABLED=1` in `.env`. It is a plain headless browser and does not hide that from websites.
- **Voice messages:** run `./scripts/setup-whispercpp.sh` once.
- **Automatic model choice:** `/model set name:auto` uses a cheaper model for everyday requests. It looks for English keywords.
- **Code:** fork the repo and clone your fork instead, so `start.sh` pulls your version.

## Commands

| Command | What it does |
|---|---|
| `/thread` | Start a thread on a model you choose |
| `/fork` | Copy this thread's conversation into a new thread and carry on there |
| `/model show`, `/model set` | Show model, effort, cost and cache time (in a channel: the defaults), or change the model |
| `/local` | Run this thread or channel on your local model, or another model server from your config |
| `/interrupt` | Stop the current turn, keep the context |
| `/stop`, `/stopall` | End the sessions here, or everywhere |
| `/clear` | Forget this conversation; in a channel, its threads too |
| `/cache` | Keep conversations cached for 5 minutes or 1 hour between messages |
| `/effort` | How hard the model thinks |
| `/progress` | How much tool activity to show |
| `/skills`, `/cron` | Manage skills and scheduled tasks |
| `/config`, `/soul` | Channel settings and personality |
| `/ping`, `/restart` | Status, and restart the bot |

## Run it permanently

```bash
./start.sh
```

This pulls the latest code, installs dependencies if needed, builds, and starts a watchdog that
restarts the bot if it crashes or stops responding. To start it at boot with
systemd, run this from the repo as the user the bot should run as:

```bash
bash scripts/render-service.sh | sudo tee /etc/systemd/system/discordclaw.service
sudo systemctl daemon-reload && sudo systemctl enable --now discordclaw
journalctl -u discordclaw -f
```

The project was called Discordclaw before release. The service, the database file
and the `DISCORDCLAW_*` variables keep that name so existing installs keep working.

To pull in upstream changes:

```bash
git remote add upstream https://github.com/NaichuanZhang/threads-harness.git
git fetch upstream && git merge upstream/main
```

## Learn more

- [Configuration](docs/configuration.md): every setting
- [Architecture](docs/architecture.md): how it works, with diagrams
- [Contributing](CONTRIBUTING.md) and [agent rules](AGENTS.md)
- [Security](SECURITY.md): the risks, and how to report a problem

## License

[MIT](LICENSE). Threads Harness began as a simplified take on
[openclaw](https://github.com/openclaw/openclaw); see [NOTICE.md](NOTICE.md). It
depends on the Claude Agent SDK, which is covered by Anthropic's own terms.
