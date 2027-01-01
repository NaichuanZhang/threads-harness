# 3. A plugin brings its own server and services

2027-01-01. Gaps 2 and half of 5 in [decision 1](0001-only-through-the-contract.md).

## The problem

A plugin could bring tools that are written down in `plugin.json`: at most ten, the same in every thread, done within
a minute, with texts and whole numbers as inputs. Somebody whose tools depend on the customer a thread is for had to
put an MCP server into `mcpServers` of the config instead, where it has no settings, is in every channel, and gets all keys
of the bot. And a program that has to stay on, such as an inbox, needed a unit of its own on the machine.

## Decision

- **`server`: an MCP server, one for each agent.** MCP says already how tools are listed, how they change, and what they
  take. So nothing of that has to be invented, and every server that exists can become a plugin.
- **`services`: programs that the bot keeps running** while the plugin is on. It starts them again, tells the operator when one
  does not stay on, and ends them with itself.
- **The bot starts both, not the agent's program.** So they get what a tool gets and none of the bot's keys, run in the
  plugin's folder, and work with every provider.
- **Both are shown before the plugin is turned on,** with their command lines, like tools and the check.

## What follows

- The limits for tools in `plugin.json` stay as they are. Who needs more brings a server.
- A server is started once, so it does not know who is asking. Rules about that stay with tools in `plugin.json`, or with
  a [profile](../profiles.md).
- A service is an app like any other when it talks to the bot: the operator lists it under `apps`. Turning on a plugin says
  that its programs may run, and not what they may do in Discord.

## What else was thought of

- **More in `plugin.json`:** lists, longer times, a program that prints the tools. That is a second MCP, and worse.
- **The server started by the agent's program,** as with `mcpServers`. Then it has the whole environment of the bot, and no
  folder of its own.
- **One server for all agents.** It could not have other tools in each thread, and one that hangs would take them from everybody.
- **systemd units for services.** They are not on every machine, and somebody would have to install, watch and remove them.
