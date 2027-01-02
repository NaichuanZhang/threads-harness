# Plugins

A plugin is a folder with things that belong together. A **tool** is a program the agent can call. A **skill** is a
text that tells it how to do something. A **check** is a program that looks for work every few minutes and wakes an
agent when there is some. A **server** is an MCP server that comes with it, and a **service** a program that stays on.
You switch a plugin on for a channel, and its settings and keys are asked for in Discord.

Which one do I need?

| You want | Use |
|---|---|
| Agents that know how to do something | A [skill](../README.md#make-it-yours): one text file |
| Agents that can do something new, with settings, in some channels | A plugin |
| A server that somebody else wrote for MCP | [`mcpServers`](configuration.md#extra-tools-mcpservers), or a plugin with a [server](#a-server) when it is to have settings, or to be in some channels only |
| Something that is looked at every few minutes, and wakes an agent | A plugin with a [check](#a-check) |
| Your own program that posts in threads, or asks with buttons | [The interface for apps](interface.md). A plugin can [keep it running](#a-service) |
| An agent that others can talk to, with little it can do | A [profile](profiles.md) |

## Use one

`/plugins` is for the operator of the bot only.

1. `/plugins list` shows what there is. The ones that come with the bot are in `plugins/` and are off. Others are
   [on GitHub](#from-github).
2. `/plugins show name:ci-watch` has the buttons. Give it its **Settings**, then press **Turn on**. The first time it is
   then on in the channel you are in and in its threads. **Everywhere**, **Nowhere** and the menu change that.
3. Agents that start after that have it. One that is running keeps what it started with: `/stop` ends it, and
   your next message starts it again with everything it knew.

`/plugins show` also says when a tool last ran and what it said when it failed.

**[ci-watch](../plugins/ci-watch)** comes with the bot. It tells an agent which builds of a repository failed on
GitHub Actions and why, and how to go about fixing one. It can also watch the main branch, and wake an agent when a
build of it fails that a push or a schedule started.

### From GitHub

```text
/plugins add from:https://github.com/owner/name
```

The address of a repository is enough when there is one plugin in it. For one of several give the folder, as in
`https://github.com/owner/name/tree/main/plugins/weather`. Authors mark theirs with the topic
[`threads-harness-plugin`](https://github.com/topics/threads-harness-plugin).

- **It is off at first.** The card shows who it is from, the very commit the bot has with a link to its files, and the command line of each
  of its tools and of everything that runs by itself. A skill can tell agents to run anything else, so read its files. Then press **Turn on**:
  it is on in this channel and its threads. If you do not want it: `/plugins remove`.
- **Nobody has reviewed it,** whatever its page says. You trust its author with everything your bot can reach. Only the
  ones marked `official` are from this project.
- **Look for an update** asks GitHub when you press it, and never by itself. When there is a newer version, the card shows what is new and
  what is gone, a link to all changes, and what will be missing until you give it a value. Nothing changes before
  you press **Update**. Settings, keys and places stay.
- **To go back,** press **Use 1.0.0**. The version before is kept on the machine, and you see again what it runs.
- **From a tag or a commit** it stays at that one. `/plugins add` with another address of the same repository leads to
  another version.
- **Do not change its files.** A look for an update puts them back as they were fetched, but only when nothing is newer.
- **A repository that somebody made again under the old name** is noticed, because the bot remembers GitHub's number for it. It
  does not know the number when GitHub gave no answer, as for a private one without a token, or after too many questions in
  an hour. Then it asks again at the next look for an update. Until it knows the number, it cannot notice this.
- **A private one** works when `git` can read it as the user the bot runs as, for example after `gh auth setup-git`. On a Mac
  started with `start:mac` the bot has [a home folder of its own](mac.md#a-home-folder-of-its-own). With a token in
  `GH_TOKEN` it can also ask for the number.

A plugin for Claude Code is something else, even if it has the same file name. Of those you can use
the skills: `/skills add-github`.

### Let it wake an agent

A plugin with a check has one more button: **Wake an agent here**.

1. It runs the check first and shows what it finds. When it does not work, you see why, and nothing is saved.
2. **Wake for these** starts an agent now, also for what one was told before. **Only for new ones** puts on hold what is
   open already.
3. From then on the check runs every few minutes. For something new the bot opens a thread in that channel, mentions
   you in it, and wakes an agent there, with the same rights as when you write yourself.

What happens after that:

- **The check alone decides what is done.** While something stays open, the agent is asked again after a few hours. After
  the last time the bot mentions you, and says nothing more until it was fine for an hour or something new comes.
- **What comes meanwhile goes into the same thread,** also for half a day after the last time. Then a new thread is opened.
- **Another channel:** press **Wake nobody**, and **Wake an agent here** in the new one.
- **`/stop`** in the thread puts what is open on hold. So does deleting it. **`/wakes`** shows it, with **Pause** and **Go on**. `/stopall`
  stops this for all plugins and apps.
- **It wakes at most ten times a day.** Then it is paused, and you are told.
- **When the check itself fails,** nobody is woken. The card says so, and you get a direct message after two hours.
- **It needs a text channel of a server** where the bot answers everything: not a DM, a forum, a channel for guests or
  one where an agent has a profile.

Each wake is an agent at work, and costs what that costs.

### What to know

- **A plugin can do what the bot can.** Its programs run as the bot's user, without a sandbox. They are not handed
  the bot's keys, but they can read the files those are in. Add only what you would run yourself.
- **Keys go into a file, not into the chat.** They are in a `keys.json` below `data/plugins/`, which only the bot's
  user can read. They are never shown again, but an agent with a shell can read that file, like `.env`.
- **Where an agent has a [profile](profiles.md) there are no plugins**, also with *Everywhere*. A profile lists
  what is there. Neither do small sessions on a [local model](configuration.md#other-model-servers-modelservers) get any.
- **Of two plugins with one name** an agent gets the one that is set closest: for its thread, then for its channel, then
  everywhere. So you can have a copy of your own on in one channel.
- **A plugin that cannot work is left out**, and the conversation goes on without it. `/plugins list` says why:
  a setting is missing, a program is not installed, or its `plugin.json` has a mistake.
- **When a folder of your own has moved,** or the whole bot is on another machine, add it again from where it is now. If
  the old folder is gone and `plugin.json` has the same name, its settings, keys and places are still there. It is off until you
  turn it on.
- **`/plugins remove`** takes away one you added, its keys and what it saved. A folder of your own stays.

- **Do not let strangers write what an agent is woken for.** It starts by itself, with a shell and your rights, and
  nobody is watching. A check on your builds or your disk is fine. One on mails, comments or messages from people you
  do not know is not: the agent would read them all by itself, and what they say can steer it.

## Write one

You need a folder with a `plugin.json`. This one tells an agent the weather:

```text
weather/
  plugin.json
  weather.mjs
  skills/plan-a-trip/SKILL.md     (if you like)
```

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "weather",
  "version": "1.0.0",
  "description": "The weather of the next days.",
  "extensions": {
    "dev.threads-harness": {
      "interface": 1,
      "settings": {
        "city": { "type": "string", "title": "City", "required": true }
      },
      "tools": [
        {
          "name": "forecast",
          "description": "The weather in our city, today or on one of the next two days.",
          "command": ["node", "weather.mjs"],
          "input": {
            "days": { "type": "integer", "description": "0 is today", "min": 0, "max": 2 }
          }
        }
      ]
    }
  }
}
```

```js
// weather.mjs
let input = "";
for await (const part of process.stdin) input += part;
const { days } = JSON.parse(input);
const city = process.env.TH_SETTING_CITY;

const response = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`);
if (!response.ok) {
  console.error(`The weather service answered ${response.status}. Try again later.`);
  process.exit(1);
}
const { weather } = await response.json();
const day = weather[days];
console.log(day ? `${city}, ${day.date}: ${day.mintempC} to ${day.maxtempC} °C` : `There is no forecast that far ahead.`);
```

Try it without Discord and without a model. This runs the tool exactly as the bot will, and prints what the
agent would get. Type it in the bot's folder. If you do not run the bot, a clone of its repository after `npm install`
is enough:

```bash
npm run plugin:try -- /home/bot/weather
npm run plugin:try -- /home/bot/weather forecast '{"days": 1}' --set city=Utrecht
```

On a Mac started with [`start:mac`](mac.md) the bot sees your folder only if it is listed in `MAC_SHARE_READONLY`.

Then `/plugins add from:/home/bot/weather` in Discord, **Settings**, **Turn on**, and ask about the weather.
The bot reads your folder where it is. When you change it, the next agent that starts has the new version.

### A tool

- **`command`** is a program and its arguments, not a line for a shell. It runs in the plugin's folder. `node` is the
  one the bot runs with. A program that starts with `./` is in your folder: it needs a first line such as
  `#!/bin/sh`, and `chmod +x`. Name any other in `requires`, for example
  `"requires": ["python3"]`, so that people are told when they do not have it.
- **`input`** is what the agent fills in, each with a `description`, and `"optional": true` if it can be left out. A
  `string` can have an `enum`, and takes 500 characters unless `maxLength` says otherwise (at most 4,000). An `integer`
  goes from 0 to 1,000,000 unless `min` and `max` say otherwise. The bot checks it. It arrives as JSON on stdin.
- **What the program prints** goes to the agent. After 20,000 characters it is cut, and the agent is told. Write it for somebody who reads: short,
  and with the ids that the next tool needs.
- **When it cannot do its work**, print the reason to stderr and end with an exit code other than 0. The agent gets
  the start and the end of it, 500 characters in all. Say what to do about it.
- It has 60 seconds. Then it is stopped, with everything it started.

A tool is a good place for rules that always have to hold. A text can be misread, but a program that refuses to
send an offer without a price refuses every time.

### A check

This whole plugin watches a disk. It has no tool and no skill, and is a shell script:

```json
{
  "name": "disk",
  "version": "1.0.0",
  "description": "Wakes an agent when the disk is nearly full.",
  "extensions": {
    "dev.threads-harness": {
      "interface": 2,
      "requires": ["df", "awk"],
      "settings": {
        "limit": { "type": "number", "title": "Full at (percent)", "default": 90 }
      },
      "check": { "command": ["./disk.sh"], "every": "10m" }
    }
  }
}
```

```sh
#!/bin/sh
used=$(df -P "$HOME" | awk 'NR == 2 { sub("%", "", $5); print $5 }')
case "$used" in ''|*[!0-9]*) echo "df does not say how full the disk is" >&2; exit 1 ;; esac
if [ "$used" -ge "${TH_SETTING_LIMIT%.*}" ]; then
  echo "{ \"text\": \"The disk is nearly full. Find out what grew, and say what can go. Delete nothing before a person agrees.\",
          \"items\": [{ \"id\": \"home\", \"text\": \"$used percent used\" }] }"
else
  echo '{ "items": [] }'
fi
```

```bash
chmod +x /home/bot/disk/disk.sh
npm run plugin:try -- /home/bot/disk --check --set limit=10
```

`every` goes from `1m` to `1d`. The program has 60 seconds, like a tool. It prints JSON:

| Field | Meaning |
|---|---|
| `items` | **Everything** that is open now, up to 100. `id`: up to 100 characters. `text`: one line, up to 500 |
| `text` | What the agent is to do, up to 4,000 characters. Can be missing when nothing is open |
| `againAfter` | How long to wait before asking again: `4h` (default), from `10m` to `7d` |
| `tries` | How often to ask before the operator is told: 2 (default), at most 10 |

- **The id says what is new.** The same id is the same thing, whatever its text says. So keep what changes, such as a number
  or a time, in the text. `disk-91-percent` as an id would wake an agent for each percent. `plugin:try --check` runs
  the check twice and tells you when an id has changed.
- **An id that is missing is done,** once it has been missing for an hour. So leave one out only when you know that it is
  done, not because you did not see it this time. With more than 100, print those that have been open longest.
- **Within that hour it is the same thing** when it comes back. When you know that something new has broken, give it a
  new id: ci-watch adds the number of the build since which it is red.
- **Keep the ids when you publish a new version.** Otherwise everything that is open wakes an agent again.
- **When you cannot look, fail:** print why to stderr and end with an exit code other than 0. Nothing is changed then, and
  nobody is asked about anything. `"items": []` says that all is fine.
- **The agent may be done when a person is not,** for example with a pull request that waits. Say in `text` what counts as
  finished work, and give `againAfter` enough time.
- **Never other people's words in `text` or an item.** The agent takes them for yours.
- A tool and the check can run at the same moment. When both write a file in `TH_DATA`, write it under another name
  and then rename it.

Say in `text` which tool to begin with, when the plugin has any. `plugins/ci-watch` is a larger example.

### A server

Tools in `plugin.json` are the same everywhere. When yours depend on the thread, take lists, need more than a
minute, or are more than ten, bring an [MCP](https://modelcontextprotocol.io) server instead:

```json
"dev.threads-harness": {
  "interface": 3,
  "requires": ["python3"],
  "server": { "command": ["python3", "server.py"] }
}
```

- It speaks MCP over stdin and stdout. What it prints to stderr goes into the log of the bot.
- **Each agent has one of its own**, which starts and ends with it, and with everything it started. `TH_PLACE` says in which
  thread it is, so it can have other tools in each, or none.
- **It has 15 seconds to start and to say which tools it has.** The agent waits for that, and so does whoever wrote to it. When
  it takes longer, the agent goes on without it. So fetch nothing slow before, and bundle what you need instead of `npx`.
- **Tools can change while the agent is there.** Send `notifications/tools/list_changed`. Claude's CLI takes new tools
  that way, but keeps the inputs of one that it knows: give a changed tool a new name.
- **It is not told who is asking**, because that changes. What depends on `TH_USER_ROLE` has to be a tool in `plugin.json`.
  A plugin with a server has no such tools beside it, so that is a plugin of its own.
- Other programs of the folder run as for a tool, and none of the limits below count for its tools. Be short all the
  same: their names are part of every conversation.
- **Claude sees the names only,** and reads the description and inputs of a tool when it looks for one. To have a tool there
  from the start, as those in `plugin.json` are, give it `"_meta": { "anthropic/alwaysLoad": true }` in your list. That
  costs room in every conversation.

`npm run plugin:try -- <folder> --server` starts it and lists its tools, `--server look '{"id": "7"}'` calls one, and
`--place discord:<id>` says where.

### A service

A program that the bot keeps running while the plugin is on, wherever that is:

```json
"services": {
  "inbox": { "command": ["node", "inbox.mjs"] }
}
```

- **It talks to the bot over `TH_SOCKET`**, with [the interface for apps](interface.md). For that the operator has to list
  it under `apps` in `data/config.json`, with a name of its own: say in your README which needs it has.
- **When it ends, it is started again**, after a second at first and five minutes at last. When it has not stayed on for
  ten minutes, the operator is told. So just end when something is wrong, and say on stderr why.
- **Stay in the foreground.** When the program itself ends, everything it started is ended as well.
- **It is ended and started again** when its settings or the version change, and with the bot. It gets `SIGTERM`, and has three
  seconds. Keep what you have to know in `TH_DATA`.
- **What it prints** is in `services/<name>.log` in the plugin's folder below `data/plugins/`. From 2 MB on a new file begins, and
  the one before it is kept. The card says whether it runs.
- It runs for nobody and in no thread, so it finds the same as a check, and `TH_SOCKET`. A plugin can have five.

`npm run plugin:try -- <folder> --service inbox` runs it in front of you.

### What a program finds in its environment

| Variable | Meaning |
|---|---|
| `TH_SETTING_<NAME>` | The value of the setting `name`, in capitals. A boolean is the text `true` or `false`. Missing when it has none |
| `TH_DATA` | A folder of its own for what it wants to keep. It survives updates. The plugin's own folder does not, so write nothing there |
| `TH_PLUGIN` | The plugin's name |
| `TH_PLACE`, `TH_PARENT` | `discord:` and the id of the thread or channel, and of the channel above it |
| `TH_CONTEXT` | The name of the [context](configuration.md#work-that-must-not-mix-contexts) that the thread is in. Missing when it is in none. Keep to it when you have records about several customers |
| `TH_FOLDER` | The agent's folder, with uploaded files in `inbox/` |
| `TH_SOCKET` | For a server and a service: the socket of [the interface for apps](interface.md) |
| `TH_USER_ID`, `TH_USER_ROLE` | For a tool: whose message the agent is working on, and `operator`, `allowed` or `outsider`. Empty when that is nobody, or more than one person at once |

A check and a service run for nobody and in no thread, so they have no `TH_PLACE` and what comes after it.

**A tool, a check and a server must not signal their process group**, as a script with `trap 'kill 0' EXIT` does: they are in the
bot's own, and that would end the bot. A service has a group of its own.

Besides these there are only `PATH`, `HOME`, `LANG` and `TZ`. The agent cannot set or change any of them, so a
program can trust who is asking.

### Settings

At most ten, each with a `type` (`string`, `number` or `boolean`) and a `title` of up to 45 characters. The rest is
optional: a `description` (100 characters), `required`, a `default`, `options` for a choice, and `sensitive` for a
key. Without a value for each one that is `required`, the plugin cannot be switched on.

### Skills

Each is a folder in `skills/` with a `SKILL.md` that has a `name` and a `description` at the top, as
everywhere else. Agents see it as `weather:plan-a-trip` and read the text when they need it. The description is part
of every conversation where the plugin is on, so say in one sentence when to read it. Other files beside it can be read
too.

Refer to your tools by their names. Leave out what the tool's description says already.

### Limits

Ten tools, ten skills, and 300 characters for each description, so that a plugin does not fill up the conversations
it is in. The names and command lines of all programs have 800 characters together, and each service takes 19 more, because
people read them before they turn it on. The folder can have 500 files and 20 MB, and no link that leads out of it.

The name of the plugin and of a skill has small letters, digits and `-`. The name of a tool, an input and a setting has
small letters, digits and `_`. A plugin's has at most 32. Names that start with `claude`, `anthropic`, `official` or `threads-harness` are reserved.

### Publish it

Put the folder in a public repository on GitHub. That is all: there is no store and nothing to register.

1. **Everything it needs is in the repository.** The bot installs and builds nothing. If you use packages from npm, bundle
   them into one file, and commit what your build makes.
2. **Try what others will get.** Your own folder can have files that git leaves out. This runs the code of that address at
   once, as you:
   ```bash
   npm run plugin:try -- https://github.com/owner/weather forecast '{"days": 1}' --set city=Utrecht
   ```
3. **Put the address into your README,** not that of a tag or a commit, so that people find your updates:
   `/plugins add from:https://github.com/owner/weather`. For one of several in a repository it is that of its folder,
   `…/tree/main/plugins/weather`.
4. **Say what it does with keys and where it sends things.** People read that before they turn it on.
5. **Add the topic [`threads-harness-plugin`](https://github.com/topics/threads-harness-plugin)** to the repository, so
   that others can find it.

**What is on the default branch is your release.** Raise `version` with each one. It is a number such as `1.2.0`. Before people update, they see which
tools, skills and settings are new or gone, and GitHub's page with all changes. A new setting that is `required`
switches the plugin off until it has a value, so give it a `default` if you can. Do not rename a setting, or people lose
what they gave for it, and do not move the plugin to another folder, or the bot does not find it any more.

An agent that is at work keeps the version it began with, so for a while an old and a new one can use `TH_DATA` at the same
time. And people can go back: what an older version finds in there has to be readable for it.

### Other programs

`plugin.json` and `skills/` follow the open [Agent Plugins](https://agent-plugins.org) format, so programs that know it
can use your skills. What is under `dev.threads-harness` is for this bot. Files of other programs in the folder,
such as hooks, are never run.

`interface` says which version of this page a plugin is made for, and a bot that is too old for a plugin says so.

| Version | What is new |
|---|---|
| 1 | Tools, skills and settings |
| 2 | A `check` |
| 3 | A `server`, and `services` |
