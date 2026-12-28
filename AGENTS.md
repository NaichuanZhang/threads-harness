# AGENTS.md

Rules for any coding agent (and human) working in this repo. `CLAUDE.md` imports
this file and adds the detailed architecture notes.

## Rule 1: no personal information in tracked files

Everything git tracks here is public, and stays in the history after it is
deleted. **No tracked file may contain personal information about anyone**: the
maintainer, users, or people who only appear in a message or log.

That covers source, tests, fixtures, comments, docs, scripts,
screenshots, commit messages, branch names and PR text. Never commit:

- **Identity:** names, usernames, emails, phone numbers, photos, or user, server
  and channel ids. Credit in `LICENSE`, `NOTICE.md`, the project's own GitHub
  URL and git authorship are the exceptions; use a GitHub no-reply email.
- **Private life:** location, employer, schedule, health, fitness, food, money,
  or anything taken from chats, memory files, logs or the database.
- **Access:** passwords, tokens, API keys, webhook URLs, cookies. A weak or
  default password counts too.
- **Machines:** hostnames, private IP addresses, home folder paths, device names.

Before every commit, read the diff and ask: *would this tell a stranger
something about a real person or their machines?* If so, take it out. When a bug
report or log is useful, describe the problem and leave out whose it was.

Use obvious fakes: `100000000000000001`, `111111111111111111`,
`user@example.com`, `box.tail1234.ts.net`, `/home/bot`.

If something does get committed, tell the maintainer at once. Revoke any
credential first: deleting it from the code does not make it safe again.

## Rule 2: keep config separate from code

**Code holds behaviour. Config holds who, where and when.** If a value would
differ for someone else running this project, it is config.

| What | Where it lives | Tracked? |
|---|---|---|
| People, servers, local LLM host | `data/config.json` | No (template: `config.example.json`) |
| Secrets, API endpoints, runtime tuning | `.env` | No (template: `.env.example`) |
| Scheduled tasks and where they post | `data/cron/jobs.json` | No |
| Per-channel settings and prompts | SQLite `channel_configs` | No |
| Personality, memory, installed skills | `data/` | No |
| Skills for everybody | `skills/` | Yes |
| Behaviour, limits, protocol constants | `src/` | Yes |

- Read config only through `getAppConfig()` in `src/shared/config.ts`. To add a
  value: extend the schema there, add it to `config.example.json` with a fake
  value, and make the feature do something sensible when it is empty.
- Never use a personal value as a default or fallback. Defaults must work for a
  stranger (`http://localhost:8080`) or turn the feature off.
- Never commit anything from `data/` or a real `.env`.

## How the rules are checked

`tests/integration/no-personal-data.test.ts` fails on Discord ids, tailnet hosts,
home paths, webhooks and common API keys, and CI scans for secrets. **They cannot
recognise names, emails, health data or places, so a passing build is not proof.**
If a check fails, move the value to config; do not loosen the check.

## Names

The product is **Threads Harness**. Internal identifiers keep the older
`discordclaw` (database file, systemd unit, `mcp__discordclaw__*` tools,
`DISCORDCLAW_*` variables, log prefixes); renaming them would break existing
installs. Use the new name in anything a user reads.

## Layout

- `src/`: the bot (TypeScript, ESM, `.js` import extensions). `src/index.ts` boots it.
- `src/providers/`: the agents behind a conversation (Claude, Codex), all with one interface. Only code in here knows how an agent works.
- `src/shared/`: config, access control, models and other helpers.
- `skills/`: the skills that come with the bot. They have to work for a stranger: English, no services or people of your own.
- `tests/integration/`: vitest. Schema changes go in `initDb()` in `src/db/index.ts`, and must be safe to run on every boot.
- `site/`: the homepage and blog, https://threads-harness.dev. Plain files in `site/public/`, apart from the bot. A post is a folder in `site/public/blog/`, listed by hand in `blog/index.html`. The fonts hold only basic Latin and common punctuation. `.github/workflows/site.yml` publishes them to Cloudflare when they change on `main`.
- `data/`: all runtime state. Gitignored; never commit anything from it.

## Commands

```bash
npm run dev        # run the bot
npm run typecheck  # tsc --noEmit
npm test           # vitest
npm run build      # compile
```

Typecheck and tests must pass before a PR.
