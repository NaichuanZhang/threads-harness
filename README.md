<p align="center">
  <img src="assets/logo.svg" width="256" alt="Thread Harness">
</p>

# Thread Harness

A self-hosted Discord agent powered by Claude. Talk to it in a channel or DM, and
it works on your machine: runs commands, edits files, browses the web, remembers
things, runs scheduled tasks, and can even open pull requests against its own code.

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
- 🌐 **Browser.** Drives a headless Chromium you can watch live and take over.
- 🎤 **Voice messages.** Transcribed on your machine with whisper.cpp.
- 🧭 **Model choice.** Picks a model per thread, or pin one. Can use a local llama.cpp server.
- 🧬 **Self-evolution.** Ask for a feature: it posts a plan, you approve, it opens a tested PR.
- 📊 **Dashboard.** Sessions, memory, cron, skills and logs in the browser.

```
You: I want a /ping command that shows latency
Bot: Build plan:
     1. src/bot/commands.ts: register /ping, reply with gateway latency
     2. README.md: document it
     Risk: needs a restart. OK to start?
You: yes
Bot: PR #8 is open and all checks pass. Want to see the diff, or shall I merge it?
```

## Quick start

You need **Node.js 20+**, **git**, an **Anthropic API key** (or a compatible
proxy), and Linux. Other systems are untested.

### 1. Get the code

**Fork** [the repo](https://github.com/NaichuanZhang/discord-harness), then clone your fork:

```bash
git clone https://github.com/YOUR_USERNAME/discord-harness.git
cd discord-harness
npm install
```

Forking matters because self-evolution opens PRs against the repo you cloned.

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
- **Voice messages:** run `./scripts/setup-whispercpp.sh` once.
- **Self-evolution:** install the [GitHub CLI](https://cli.github.com) and run `gh auth login`. PRs wait for your OK unless you set `EVOLUTION_AUTO_MERGE=true`.

## Commands

| Command | What it does |
|---|---|
| `/thread` | Start a thread on a model you choose |
| `/model` | Show or change the model |
| `/local` | Run this thread or channel on your local model |
| `/interrupt` | Stop the current turn, keep the context |
| `/stop`, `/stopall` | End the sessions here, or everywhere |
| `/clear` | Forget this conversation |
| `/progress` | How much tool activity to show |
| `/skills`, `/cron` | Manage skills and scheduled tasks |
| `/config`, `/soul` | Channel settings and personality |
| `/caveman` | Very short replies |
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
git remote add upstream https://github.com/NaichuanZhang/discord-harness.git
git fetch upstream && git merge upstream/main
```

## Learn more

- [Configuration](docs/configuration.md): every setting
- [Architecture](docs/architecture.md): how it works, with diagrams
- [Contributing](CONTRIBUTING.md) and [agent rules](AGENTS.md)
- [Security](SECURITY.md): the risks, and how to report a problem

## License

[MIT](LICENSE). Thread Harness began as a simplified take on
[openclaw](https://github.com/openclaw/openclaw); see [NOTICE.md](NOTICE.md). It
depends on the Claude Agent SDK, which is covered by Anthropic's own terms.
