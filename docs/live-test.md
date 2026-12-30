# Live test

`npm test` never talks to Discord or a model. The live test does: it starts this
checkout's bot, talks to it in a real channel, and checks what a person would see:
threads, answers, files, buttons, commands, scheduled jobs, restarts.

Run it before a release, or before merging a change to sessions, messages or
commands. It takes about four minutes, costs a few cents on a small model, and
leaves its threads behind.

## What belongs here

Ask who decides whether the check passes:

- **Only the bot and the Claude CLI:** write it for `npm test`, with `openServer()` from
  `tests/helpers/whole-bot.ts`. The bot is real there too, but Discord runs locally and
  the model says what the test tells it to. It is free, takes seconds and runs on every
  pull request. It suits threads, buttons, commands, `/stop`, `/clear`, forks, side
  questions, what the model was sent, and what a restart leaves behind.
- **Discord:** test it here. Only the real one says whether it accepts a card, form, poll,
  event, pin or voice message, and only it has direct messages, forums and rate limits.
- **The model:** test it here. A scripted one cannot show that a real one picks the right
  tool, follows a prompt, finds a note or keeps a fact when a conversation is compacted.
  The same goes for prompt cache and cost figures, Codex, model servers and the browser.

After a change to something that is tested in both places, run its live check once too:
`npm run test:live -- ask_ btw`.

## Set up once

1. Make a second Discord application and a private server only for testing, and run
   `npm run setup` in the checkout you want to test. **Never use a bot that is
   running somewhere else:** two copies with one token both answer.
2. Stop that bot.

## Run it

```bash
npm run test:live                 # everything
npm run test:live -- fork cron    # only the checks whose name contains one of these
```

| Variable | |
|---|---|
| `LIVE_CHANNEL_ID` | The channel to use. Default: the first text channel, if the bot is in one server |
| `LIVE_MODEL` | Part of a model name for everything after the first answer (default: `haiku`) |
| `LIVE_BOT_COMMAND` | A command to start the bot through, such as `scripts/mac/sandbox.sh` on a Mac |
| `LIVE_BOT_ENV` | Extra variables for the bot, as `A=1 B=2` |
| `LIVE_BROWSER=1` | Also test the browser. Needs `BROWSER_ENABLED=1` in `LIVE_BOT_ENV` or `.env` |
| `LIVE_CODEX=1` | Also test Codex threads. Needs `npm run codex:setup` |
| `LIVE_GATEWAY=<name>` | Also test this server from `modelServers`, one with `"protocol": "openai-responses"`. Needs Codex, but no sign-in |
| `LIVE_COMPACT=<folder>` | Also test compaction, at the lowest limit that `/autocompact` gives. The folder is the bot's `.claude/projects`. Leave Claude Code's two variables for the limit unset |
| `LIVE_OLD_THREAD=<id>` | A thread from an earlier run, printed at its end, to prove that an update keeps conversations |

Checks for something this version or setup does not have are skipped. The one for
[apps](interface.md) adds an entry to `data/config.json` while it runs, and takes it out again.

## How it speaks as a person

Discord does not let a program act as a user, and the bot ignores other bots. So
the test posts real messages with the bot's own account, and `tests/live/stand-in.mjs`,
loaded into the bot for the test only, says they came from the operator. Commands
and buttons are built the way Discord sends them, and the bot's private answers to
them are recorded instead of sent. Everything else is the real thing.

That means it cannot notice a command that Discord itself would refuse, or how
something looks. Look at the threads it leaves behind now and then.
