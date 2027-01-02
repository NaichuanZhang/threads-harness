# Security

## Read this before you run it

Threads Harness is an agent with a shell, not a sandboxed chatbot.

- **Anyone you allow to talk to it can run any command on the machine**, as the
  user the bot runs as, whether Claude or Codex answers. There is no permission
  prompt or tool filter. Only put people in `allowedUserIds` you would give an
  SSH login. For anyone else there are [guest
  threads](docs/configuration.md#guest-threads-discordguestthreads): one thread,
  no shell, only the tools you list. Those tools run as the bot's user, so treat
  what they receive as untrusted input. In [guest
  servers](docs/configuration.md#guest-servers-discordguestservers) listed members
  can chat all over one server, with no tools at all. An agent that works in the same
  thread can read what they write, marked as untrusted, but that does not rule out
  that it is steered by it.
- **A [profile](docs/profiles.md) takes things away from an agent:** it has no shell
  or a walled one, no notes and no keys, and only the tools you list. People you name
  there can talk to it without being in `allowedUserIds`. Claude's CLI enforces this,
  so it is as good as the CLI's own walls, and what a tool does is up to that tool.
- **So can whoever runs a model server you add.** On `/local` or a server from
  `modelServers`, they see the whole conversation, and their model decides which
  commands run on the bot's machine.
- **Sessions can read every secret in `.env` and in the [key box](docs/configuration.md#keys-keys)**,
  including your Discord, GitHub and model credentials, also a key that is for the bot only. They can also read the Codex sign-in in `data/codex/home`,
  which on a ChatGPT plan is your personal account.
- **Content can carry instructions.** Web pages, files, forwarded messages and
  other people's posts the bot reads may try to steer it (prompt injection).
- **A skill from somebody else is as good as their program.** Agents do what it says,
  with everything the bot can reach. The operator sees what is in one from GitHub before
  it is installed. That stops mistakes, not an agent that copies the folder itself, and
  nobody has checked the skill for you.
- **A [plugin](docs/plugins.md) is a program that runs as the bot's user,** without a
  sandbox. It is not handed the bot's keys, but it can read the files they are in. In
  Discord only the operator can add one or switch it on, and none runs where an agent has
  a profile. That is no wall: an agent with a shell can change `data/plugins` itself.
- **Nobody reviews plugins from GitHub.** Only those marked `official` are from this project.
  Before you turn one on, or take an update, the bot shows the commit, and the command line
  of each of its tools and of its check. What these programs do is in their files, and a
  skill can tell agents to run anything else, so read those too. Removing a plugin takes
  its files and its keys away, and undoes nothing it did.
- **A plugin with a check starts agents by itself,** with a shell and while nobody is watching.
  Do not use that for things that strangers can write.
- **It can change its own code.** The checkout is on the same disk, and the
  prompt asks it to use a branch and a pull request, but nothing enforces that.
- **A live-view link controls the browser.** With the browser switched on, anyone
  who has a link can watch it and take over for 15 minutes. The live view is
  plain HTTP and listens on `127.0.0.1` unless you set `BROWSER_VIEW_HOST` (or
  still have `GATEWAY_HOST`, its old name). The bot opens no other network port.

## Recommended setup

1. Run it as its own unprivileged user, ideally in a VM or on a spare machine
   with nothing on it you cannot lose. On a Mac you also use yourself,
   [`npm run start:mac`](docs/mac.md) hides your home folder from it. That helps, but
   it is weaker than a machine of its own.
2. Keep `allowedUserIds` empty until you need it.
3. Give it its own API keys with spending limits, and, if it needs GitHub, a token
   limited to the repositories it works on.
4. To open the live view from another machine, use an SSH tunnel
   (`ssh -L 3000:127.0.0.1:3000 your-host`), a VPN or an HTTPS proxy. Never put it
   on the open internet.
5. Turn on branch protection for any repository it can push to.

## A plugin that does harm

1. Remove it, and stop the bot.
2. What it started can still be running, and it can have changed whatever the bot's user can
   write. End that user's other programs. If you are not sure, set the machine up again.
3. Only then change the keys that your bot has.
4. [Report the repository to GitHub](https://docs.github.com/en/communities/maintaining-your-safety-on-github/reporting-abuse-or-spam),
   and tell us as described below. We cannot take it down or switch it off for others.

## Reporting a vulnerability

Please report privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**. Include the steps to
reproduce it and what an attacker gains. Only the latest `main` is supported.

An allowed user running commands is by design. Someone who is *not* allowed
reaching the bot or a browser live view is a vulnerability.
