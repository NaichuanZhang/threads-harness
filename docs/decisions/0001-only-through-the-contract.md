# 1. Apps and plugins use the bot through its contract only

2026-12-31.

## The problem

Whoever builds something larger on this bot needs more than an agent in a thread: their own tools, their
own records, messages with buttons, threads that wake when something happens. What the bot did not offer
could still be had by writing its config file, reading its database or calling Discord with its token.
That works until the bot changes inside, and then neither side can be changed alone.

## Decision

The contract is:

1. **`/v0` on the control socket**, as [The interface for apps](../interface.md) describes it
2. **The plugin format**, as [Plugins](../plugins.md) describes it: tools, skills, checks, settings and
   the `TH_*` variables
3. **The settings that the operator writes** into `data/config.json` and `.env`, as
   [Configuration](../configuration.md) and [Profiles](../profiles.md) describe them

Everything else belongs to the bot and can change with any update: the database and its tables, the
folders under `data/sdk/`, where and how agents keep their records, what the bot's own small print looks
like, the modules in `src/`, and the bot's Discord token.

## What follows

- **What one install is for never goes into `src/`.** It is a plugin or an app, in a repository of its own.
- **Something missing is added to the contract in general words**, in a pull request of its own, with a use
  for somebody who has never heard of the install that asked for it.
- **The contract grows, it does not shift.** A field that is there keeps its meaning. What has to go is
  listed under the changes of its page first, and still works for a while.
- **The config file is for people.** A program does not write it. Today some things can only be had there,
  so a program that has to change them by itself needs a way over `/v0`.

## What is missing today

In the order in which it ties programs to the inside of the bot:

1. An app cannot keep its own places up to date: which threads it wakes and gives tools to, which of them
   belong together, which model answers there. The operator should allow the range once, and the app the
   rest. **There since [decision 2](0002-an-app-keeps-its-own-places.md).**
2. Tools of a plugin end after 60 seconds, take no lists, are at most ten, and are the same everywhere. **A plugin can
   bring a server since [decision 3](0003-a-plugin-brings-its-own-programs.md).**
3. An app cannot read one message by its id, see who joined, make or rename a thread, or list channels. **There since
   [decision 4](0004-apps-reach-discord-through-the-bot.md).**
4. The `used` event has the totals of a stretch of work. Single steps, subagents and anything older than a
   week are missing.
5. A new thread cannot be given first notes, and a program cannot ask the bot to keep it running. **There since decisions
   4 and 3.**
6. Nothing tells a program what the bot it talks to can do.
