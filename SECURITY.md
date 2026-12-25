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
- **Content can carry instructions.** Web pages, files, forwarded messages and
  other people's posts the bot reads may try to steer it (prompt injection).
- **It can change its own code.** The checkout is on the same disk, and the
  prompt asks it to use a branch and a pull request, but nothing enforces that.
- **The dashboard is as powerful as the bot.** It listens on `127.0.0.1` unless
  you set `GATEWAY_HOST`. Other machines then need `GATEWAY_TOKEN`; programs on
  the same machine never do. It is plain HTTP.

## Recommended setup

1. Run it as its own unprivileged user, ideally in a VM or on a spare machine
   with nothing on it you cannot lose.
2. Keep `allowedUserIds` empty until you need it.
3. Give it its own API keys with spending limits, and, if it needs GitHub, a token
   limited to the repositories it works on.
4. To reach the dashboard from another machine, use an SSH tunnel
   (`ssh -L 3000:127.0.0.1:3000 your-host`), or a VPN or HTTPS proxy with a long
   random `GATEWAY_TOKEN` (`openssl rand -hex 32`). Never the open internet.
5. Turn on branch protection for any repository it can push to.

## Reporting a vulnerability

Please report privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**. Include the steps to
reproduce it and what an attacker gains. Only the latest `main` is supported.

An allowed user running commands is by design. Someone who is *not* allowed
reaching the bot, the dashboard API or a browser live view is a vulnerability.
