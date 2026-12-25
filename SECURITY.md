# Security

## Read this before you run it

Threads Harness is an agent with a shell, not a sandboxed chatbot.

- **Anyone you allow to talk to it can run any command on the machine**, as the
  user the bot runs as. There is no permission prompt or tool filter. Only put
  people in `allowedUserIds` you would give an SSH login. For anyone else there
  are [guest threads](docs/configuration.md#guest-threads-discordguestthreads):
  one thread, no shell, only the tools you list. Those tools run as the bot's
  user, so treat what they receive as untrusted input.
- **Sessions can read every secret in `.env`**, including your Discord, GitHub
  and model credentials.
- **A Claude plan token stands for your personal account.** `CLAUDE_CODE_OAUTH_TOKEN`
  works for a year and has no spending limit of its own. Whoever gets it can use up
  your plan, and your paid usage credits if you turned those on. To revoke it, open
  claude.ai, go to **Settings > Account > Where you're logged in** and log out its
  entry; if it is not listed, delete it under **Settings > Claude Code**. **Log out of
  all devices** ends it too ([Anthropic's steps](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)).
  Removing it from `.env` does not revoke it.
- **Content can carry instructions.** Web pages, files, forwarded messages and
  other people's posts the bot reads may try to steer it (prompt injection).
- **It can change its own code.** The checkout is on the same disk, and the
  prompt asks it to use a branch and a pull request, but nothing enforces that.
- **A live-view link controls the browser.** With the browser switched on, anyone
  who has a link can watch it and take over for 15 minutes. The live view is
  plain HTTP and listens on `127.0.0.1` unless you set `BROWSER_VIEW_HOST` (or
  still have `GATEWAY_HOST`, its old name). The bot opens no other network port.

## Recommended setup

1. Run it as its own unprivileged user, ideally in a VM or on a spare machine
   with nothing on it you cannot lose.
2. Keep `allowedUserIds` empty until you need it.
3. Give it its own API keys with spending limits, not a Claude plan token. If it
   needs GitHub, give it a token limited to the repositories it works on.
4. To open the live view from another machine, use an SSH tunnel
   (`ssh -L 3000:127.0.0.1:3000 your-host`), a VPN or an HTTPS proxy. Never put it
   on the open internet.
5. Turn on branch protection for any repository it can push to.

## Reporting a vulnerability

Please report privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**. Include the steps to
reproduce it and what an attacker gains. Only the latest `main` is supported.

An allowed user running commands is by design. Someone who is *not* allowed
reaching the bot or a browser live view is a vulnerability.
