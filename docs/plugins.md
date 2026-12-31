# Plugins

A plugin is a folder with tools and skills that belong together. A **tool** is a program the agent can call.
A **skill** is a text that tells it how to do something. You switch a plugin on for a channel, and its settings
and keys are asked for in Discord.

Which one do I need?

| You want | Use |
|---|---|
| Agents that know how to do something | A [skill](../README.md#make-it-yours): one text file |
| Agents that can do something new, with settings, in some channels | A plugin |
| A server that somebody else wrote for MCP | [`mcpServers`](configuration.md#extra-tools-mcpservers) |
| Your own program that starts the work, or asks with buttons | [The interface for apps](interface.md) |
| An agent that others can talk to, with little it can do | A [profile](profiles.md) |

## Use one

`/plugins` is for the operator of the bot only.

1. `/plugins list` shows what there is. The ones that come with the bot are in `plugins/` and are off.
2. `/plugins show name:ci-watch` has the buttons. Give it its **Settings**, then press **Turn on**. The first time it is
   then on in the channel you are in and in its threads. **Everywhere**, **Nowhere** and the menu change that.
3. Agents that start after that have it. One that is running keeps what it started with: `/stop` ends it, and
   your next message starts it again with everything it knew.

`/plugins show` also says when a tool last ran and what it said when it failed.

**[ci-watch](../plugins/ci-watch)** comes with the bot. It tells an agent which builds of a repository failed on
GitHub Actions and why, and how to go about fixing one.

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
- **`/plugins remove`** takes away one you added, its keys and what it saved. Your folder stays.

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
agent would get:

```bash
npm run plugin:try -- /home/bot/weather
npm run plugin:try -- /home/bot/weather forecast '{"days": 1}' --set city=Utrecht
```

On a Mac started with [`start:mac`](mac.md) the bot sees your folder only if it is listed in `MAC_SHARE_READONLY`.

Then `/plugins add folder:/home/bot/weather` in Discord, **Settings**, **Turn on**, and ask about the weather.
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

### What a program finds in its environment

| Variable | Meaning |
|---|---|
| `TH_SETTING_<NAME>` | The value of the setting `name`, in capitals. Missing when it has none |
| `TH_DATA` | A folder of its own for what it wants to keep. It survives updates |
| `TH_PLUGIN` | The plugin's name |
| `TH_PLACE`, `TH_PARENT` | `discord:` and the id of the thread or channel, and of the channel above it |
| `TH_FOLDER` | The agent's folder, with uploaded files in `inbox/` |
| `TH_USER_ID`, `TH_USER_ROLE` | Whose message the agent is working on, and `operator`, `allowed` or `outsider`. Empty when that is nobody, or more than one person at once |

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
it is in. The folder can have 500 files and 20 MB, and no link that leads out of it.

The name of the plugin and of a skill has small letters, digits and `-`. The name of a tool, an input and a setting has
small letters, digits and `_`. A plugin's has at most 32. Names that start with `claude`, `anthropic`, `official` or `threads-harness` are reserved.

### Other programs

`plugin.json` and `skills/` follow the open [Agent Plugins](https://agent-plugins.org) format, so programs that know it
can use your skills. What is under `dev.threads-harness` is for this bot. Files of other programs in the folder,
such as hooks, are never run.

`interface` says which version of this page a plugin is made for. It goes up only when something changes that an older
plugin could trip over, and a bot that is too old for a plugin says so.
