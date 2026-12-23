# Contributing

Bug reports, fixes and small focused features are welcome. For anything large,
open an issue first so we can agree on the approach before you build it.

## Set up

```bash
git clone https://github.com/YOUR_USERNAME/discord-harness.git && cd discord-harness
npm install
npm run typecheck && npm test
```

The tests need no Discord token, API key or config file. To run the bot itself,
follow the [README](README.md) with a separate test bot and server.

## Before you open a PR

- `npm run typecheck` and `npm test` pass. CI runs both, plus a secret scan.
- New behaviour has a test in `tests/integration/`.
- Docs match: `README.md`, `docs/`, and `CLAUDE.md` for architecture notes.
- **No personal data, anywhere.** No real Discord ids, hostnames, home paths,
  tokens or names, including in tests, commit messages and PR text. Use the
  fakes listed in [AGENTS.md](AGENTS.md). A test enforces this for files.

Should it be a [skill](docs/architecture.md#key-systems) instead? If existing
tools can do it with the right instructions, a `SKILL.md` needs no code change.

PRs written with AI help are fine. You are responsible for what they contain, so
read the diff first. If your bot opened the PR itself, make sure it targets your
fork unless you mean to send the change here.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.
Contributions are licensed under the [MIT License](LICENSE).
