# Security

## Read this before you run it

Discord Harness is an agent with a shell, not a sandboxed chatbot.

- **Anyone you allow to talk to it can run any command on the machine**, as the
  user the bot runs as. There is no permission prompt, tool filter or limited
  mode. Only list people in `data/config.json` you would give an SSH login.
- **Sessions can read every secret in `.env`**, including your Discord, GitHub
  and model credentials.
- **Content can carry instructions.** Web pages, files, forwarded messages and
  other people's posts the bot reads may try to steer it (prompt injection).
- **It can rewrite itself.** Self-evolution PRs wait for you by default. With
  `EVOLUTION_AUTO_MERGE=true` they deploy with no human reading the diff.
- **The dashboard listens on all network interfaces.** Other machines need
  `GATEWAY_TOKEN`; processes on the same machine do not. It is plain HTTP.

## Recommended setup

1. Run it as its own unprivileged user, ideally in a VM or on a spare machine
   with nothing on it you cannot lose.
2. Keep `allowedUserIds` empty until you need it.
3. Give it its own API keys with spending limits, and a GitHub token limited to
   your fork.
4. Use a long random `GATEWAY_TOKEN` (`openssl rand -hex 32`), and put the
   dashboard behind a VPN or an HTTPS proxy instead of the open internet.
5. Turn on branch protection for your fork.

## Reporting a vulnerability

Please report privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**. Include the steps to
reproduce it and what an attacker gains. Only the latest `main` is supported.

An allowed user running commands is by design. Someone who is *not* allowed
reaching the bot, the dashboard API or a browser live view is a vulnerability.
