# Configuration

Two files, both gitignored:

- **`data/config.json`** says who and where: the operator, allowed users,
  servers, channels and local LLM host. Copy `config.example.json`.
- **`.env`** holds secrets and runtime tuning. Copy `.env.example`, which also
  lists the less common settings (model router, browser, whisper.cpp).

## `data/config.json`

| Field | Description |
|---|---|
| `discord.operatorUserId` | You. Always allowed; also receives cron DM fallbacks. **The bot answers nobody until this or `allowedUserIds` is set** |
| `discord.allowedUserIds` | Other people who may use the bot. Each one gets full shell access: see [SECURITY.md](../SECURITY.md) |
| `discord.mentionOnlyGuildIds` | Servers where the bot only answers a direct @mention |
| `discord.channels.deploy` | Channel for deployment notices. Empty = none |
| `discord.channels.reflection` | Channel for self-improvement proposals. Empty = recorded, not posted |
| `localLlm.baseUrl`, `localLlm.model` | Local llama.cpp server used by `/local` |

Ids are strings, in quotes. Edits apply without a restart, except the reflection
channel. An invalid edit is logged and the previous config stays in use.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | Discord bot token |
| `ANTHROPIC_API_KEY` | Yes* | Anthropic API key |
| `ANTHROPIC_BASE_URL` | No | Proxy URL (overrides default API endpoint) |
| `ANTHROPIC_AUTH_TOKEN` | No | Auth token for proxy (used instead of API key) |
| `ANTHROPIC_MODEL` | No | Fallback model name (default: `claude-opus-5-5`, or `anthropic.claude-opus-5-5` behind a proxy). A `/model` selection is stored in the DB and takes precedence. |
| `GATEWAY_PORT` | No | Dashboard port (default: `3000`) |
| `GATEWAY_HOST` | No | Address the dashboard and browser live view listen on (default: `127.0.0.1`, this machine only) |
| `GATEWAY_TOKEN` | No | Token for dashboard/API access from another machine. Unset = only this machine can use it. Make it long and random: `openssl rand -hex 32` |
| `EVOLUTION_AUTO_MERGE` | No | `true` = self-evolution PRs merge and deploy on their own once checks pass. Default `false`: they wait for you |
| `GATEWAY_PUBLIC_URL` | No | Public URL for the gateway (used for browser live-view links) |
| `SESSION_TTL_HOURS` | No | Session expiry (default: `24`) |
| `DISCORD_WEBHOOK_URL` | No | Webhook for `start.sh` notifications (deploys, crashes) |
| `DISCORDCLAW_DATA_DIR` | No | Where all runtime state lives (default: `data/` in the checkout) |
| `DISCORDCLAW_CONFIG` | No | Path to the deployment config (default: `config.json` in the data directory) |
| `OPERATOR_USER_ID`, `ALLOWED_USER_IDS`, `MENTION_ONLY_GUILD_IDS`, `DEPLOY_CHANNEL_ID`, `REFLECTION_CHANNEL_ID` | No | Override the matching fields in `data/config.json` |
| `REFLECTION_INTERVAL_HOURS` | No | How often the reflection daemon runs (default: `6`) |
| `REFLECTION_LOOKBACK_HOURS` | No | Signal lookback window (default: `24`) |
| `REFLECTION_MIN_SIGNALS` | No | Minimum signals before reflection triggers (default: `3`) |
| `REFLECTION_MODEL` | No | Claude model for reflection analysis (default: same as `ANTHROPIC_MODEL`) |
| `SDK_IDLE_MS` | No | Session idle timeout before teardown (default: `1800000` = 30 min) |
| `SDK_TURN_TIMEOUT_MS` | No | Interrupt a turn that runs longer than this (default: `900000` = 15 min) |
| `SDK_TURN_MAX_COST_USD` | No | Soft cost cap per turn — over it, the usage footer says so. `0` (default) disables the warning |
| `SDK_ATTACHMENT_MAX_BYTES` | No | Per-file cap on attachments downloaded into the session inbox (default: `26214400` = 25 MB) |
| `SDK_INBOX_MAX_AGE_MS` | No | How long downloaded attachments are kept before pruning (default: `86400000` = 24 h) |
| `SDK_ANTHROPIC_API_KEY` | No | Opt into API-key auth for sessions (overrides inherited model auth) |
| `SDK_ANTHROPIC_MODEL` | No | Override the model used by sessions |
| `SDK_ANTHROPIC_BASE_URL` | No | Alternate Anthropic-compatible endpoint for sessions (e.g. a local gateway) |

The `SDK_*` names above are also read under their pre-rename `PILOT_*` spellings, so an existing `.env` keeps working.

*Either `ANTHROPIC_API_KEY` or `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` required.
