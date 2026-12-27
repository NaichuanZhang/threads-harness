# Hosting the bot on a Mac

`npm run start:mac` runs the bot in a macOS sandbox. Its sessions then cannot read your
home folder, except the checkout and the folders you share with them. Use it when the
bot lives on a Mac that you also use yourself.

Do steps 1 and 2 of the [quick start](../README.md#quick-start) first. Then, in the
checkout:

```bash
npm run start:mac
```

It starts the same watchdog as `./start.sh`, which restarts the bot when it crashes and
[keeps the Mac awake](../README.md#run-it-permanently) while it has power. Leave the
window open. Ctrl+C or closing the window stops the bot and everything its
sessions started. Tested on macOS 26.

Do not use `kill -9`: the bot and its helper then go on. The next `npm run start:mac`
says how to stop that bot. Start once more after that, and it ends the old helper too.

## What the sandbox does

| Sessions can | Sessions cannot |
|---|---|
| read and change the checkout, `data` and the temporary folders | read anything else in your home folder or on other disks |
| read the folders you share, and change them if you allow it | change anything else on this Mac, such as your programs |
| run the programs that are installed | use your keychain, clipboard, SSH agent, Docker or Spotlight |
| use the internet and your network | stop your programs, or start one outside the sandbox |
| | change `.env`, `scripts/mac`, or the checkout's git hooks and git settings |

**This limits accidents and prompt injection. It is not airtight:**

- The network is open. A session can reach the internet, your network, and every
  program on this Mac that listens on a port.
- A session can still read every key in `.env`.
- The temporary folders are shared with your other programs. A session can read and change
  what they keep there.
- A permission you gave your terminal app, such as screen recording, also counts for the bot.
- **What you run in the checkout yourself runs outside the sandbox**, and a session may
  have changed it. That goes for `npm test` and `npm run setup`, and for
  `npm run start:mac` too, because updates must be able to change `package.json`.
  `./scripts/mac/start.sh` does the same and cannot be changed from inside. Give the bot
  a checkout of its own, and do your own work in another one.
- Apple marks `sandbox-exec`, the tool behind this, as deprecated. If a future macOS
  drops it, the bot does not start.

A separate computer or a virtual machine is a stronger wall.

To look around the way a session does, put a command after `scripts/mac/sandbox.sh`:

```bash
scripts/mac/sandbox.sh ls ~/Documents     # Operation not permitted
```

## Settings

They go in `.env`. Put each value in single quotes: an update reads the file as shell
code, where double quotes let `$(...)` run. Start the bot again after a change, because
`/restart` does not apply it.

| Setting | |
|---|---|
| `MAC_SHARE_READONLY` | Folders that sessions may read |
| `MAC_SHARE_WRITABLE` | Folders that sessions may read and change |
| `MAC_HELPER_COMMAND` | A command to run next to the bot, outside the sandbox |
| `MAC_HELPER_URL` | An address that answers once the helper is ready |

**Folders** are full paths, separated by colons:

```bash
MAC_SHARE_READONLY='/Users/you/Documents/Notes:/Users/you/Music'
MAC_SHARE_WRITABLE='/Users/you/Projects/website'
```

A channel's [project folder](configuration.md#project-folders-config-set-project) has to
be in one that sessions may change.

They have to exist, and your whole home folder is refused. If one folder is inside
another, the setting of the inner one counts for it.

**The helper** is for a program that needs something the bot should not see, such as a
proxy with the login of your cloud account: see [LiteLLM](litellm.md).

- It runs in `data/helper`, which sessions cannot read or change. Keep its files there.
  A session could change a script that is anywhere else in the checkout.
- It has to stay in the foreground. When it ends, it is started again after 5 seconds.
- The bot starts when `MAC_HELPER_URL` answers. An error such as 401 does not count, so
  take an address that needs no login. If there is no good answer within about two
  minutes, everything stops. If there already is one, no helper is started.
- Its output is in `data/helper/helper.log`.

## A home folder of its own

Inside the sandbox the home folder is `data/mac-home`. It starts out empty: no git name,
no SSH keys, no logins. Put what the bot needs there, such as a `.gitconfig`. Variables
from your shell do not reach the bot either, so put those in `.env`.

Conversations from before you used the sandbox start over, because their history is in
your own home folder. To keep them, copy it once, with the bot stopped:

```bash
mkdir -p data/mac-home/.claude/projects
cp -R ~/.claude/projects/*-sdk-workspace-* data/mac-home/.claude/projects/
```

## Start it when you log in

Save this as `~/Library/LaunchAgents/threads-harness.plist`. Replace `/Users/you` and
`/FOLDER/OF/NODE`, which is what `dirname "$(which node)"` prints.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>threads-harness</string>
  <key>ProgramArguments</key>
  <array><string>/Users/you/threads-harness/scripts/mac/start.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/FOLDER/OF/NODE:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>45</integer>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/threads-harness.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/threads-harness.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/threads-harness.plist   # start, now and at every login
launchctl bootout gui/$(id -u)/threads-harness                                  # stop
```

Do not keep the checkout in Desktop, Documents or Downloads: macOS asks before a
program may open those, and at login nobody is there to answer.

## Updates

`/restart` updates the bot inside the sandbox, as usual. Two things are different:

- An update that changes `scripts/mac` is refused, because the sandbox protects those
  files. The log says so, and the bot goes on with the old version. Stop it, run
  `git pull && npm ci` yourself and start it again.
- Git cannot use your keychain or SSH keys. A public `https://` address needs neither.

The checkout has to be a normal clone. A git worktree keeps its history in another folder.

## What does not work inside

- **`ps`, `top`, `sudo` and `crontab`.** macOS refuses them in any sandbox. So after a
  crash the bot cannot look for commands that a session left running. They end when you
  stop `start:mac`.
- **Installing programs**, with Homebrew or `npm install -g`. Install them yourself;
  sessions can use them right away.
- **Programs that need a terminal**, such as `tmux`, and sockets in `/tmp`.
- **The browser tools**, unless you add these two lines next to `BROWSER_ENABLED=1`.
  Chromium cannot use its own sandbox inside another one, so it runs without.

  ```bash
  BROWSER_NO_SANDBOX=1
  BROWSER_BIN='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ```

- **`git push -u` from a worktree of the checkout** says it could not write
  `.git/config`. The push itself works.

Codex threads work in the sandbox.
