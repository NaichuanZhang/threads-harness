# Contributing

Bug reports, fixes and small focused features are welcome. For anything large,
open an issue first so we can agree on the approach before you build it.

## Set up

```bash
git clone https://github.com/YOUR_USERNAME/threads-harness.git && cd threads-harness
npm install
npm run typecheck && npm test
```

The tests need no Discord token, API key or config file. To run the bot itself,
follow the [README](README.md) with a separate test bot and server.

## Before you open a PR

- `npm run typecheck` and the tests near your change pass (`npx vitest run <file>`). CI runs all of them in about two minutes, plus a secret scan.
- New behaviour has a test in `tests/integration/`.
- For changes to sessions, messages or commands: say whether you ran the [live test](docs/live-test.md)
  against real Discord. It is not required, a maintainer can do it.
- Docs match: `README.md`, `docs/`, and `CLAUDE.md` for architecture notes.
- A major feature has a line in [CHANGELOG.md](CHANGELOG.md).
- **No personal data, anywhere.** No real Discord ids, hostnames, home paths,
  tokens or names, including in tests, commit messages and PR text. Use the
  fakes listed in [AGENTS.md](AGENTS.md). A test enforces this for files.

Should it be a [skill](docs/architecture.md#key-systems) instead? If existing
tools can do it with the right instructions, a `SKILL.md` needs no code change. If
it needs a program of its own but nothing new from the bot, it can be a
[plugin](docs/plugins.md), which also works from your own folder.

PRs written with AI help are fine. You are responsible for what they contain, so
read the diff first.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.
Contributions are licensed under the [MIT License](LICENSE).
