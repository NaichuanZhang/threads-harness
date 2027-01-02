---
name: skill-manager
description: Write, install, change, switch off or remove a skill of this bot. Use it when somebody says "make this a skill", "remember how to do this" or "install this skill", when a way of working was explained that will be needed again, or when a skill does not show up.
---

# Skills

A skill is a folder with a `SKILL.md`. Every conversation sees the name and the
description of every skill, and reads the rest only when it needs it.

- **Installed skills** are in `skills/` in the bot's data folder, the one with `memory/` in it that your instructions name.
- **Built-in skills** come with the bot and are in its checkout. Never edit them there. To change one, install a skill with the same name: it is used instead, and removing it brings the built-in one back.

## Skill, memory or code?

- A way of doing something, in steps → a skill.
- A fact or a preference → a file in `memory/`.
- A new tool, command or connection → a change to the bot, as a pull request.

Look at the list first. Often an existing skill only needs a few more lines.

## Write one

```markdown
---
name: release-notes
description: Write release notes from merged pull requests. Use it when somebody asks for release notes, a changelog, or what changed since a version.
---

# Release notes

1. …
```

- **The description decides whether the skill is ever used.** One line: what it does, then when to use it, with the words people really say. Put the most important rule in it, for whoever does not read on.
- The name has small letters, digits and hyphens, and is also the name of the folder.
- Write what you could not know without it: the steps, the paths, the exact commands, what went wrong before. Leave out what every agent knows.
- Keep `SKILL.md` under about 150 lines. Longer material and scripts go in files next to it that it names.
- No passwords or keys in it. A script reads a key from a variable such as `$OPENAI_API_KEY`, and the skill names that variable. Whoever lacks it asks the operator with `request_key`, which stores it for later.
- Run every command in it once before you call it finished.

## Install and manage

Write the folder to `<data folder>/skills/<name>/`. The bot notices it within
seconds. Check that it is there:

```bash
SOCK=<data folder>/control.sock
curl -s --unix-socket "$SOCK" http://bot/skills | jq '.skills[] | {id, name, enabled, source: .source.type}'
```

| To | Do |
|---|---|
| Install from GitHub | `/skills add-github`, or `POST http://bot/skills` with `{"source":"github","url":"…"}`. The operator gets a direct message with what is in it and decides, so say that you asked and do not wait for it. Never copy one from the internet into the folder yourself to get around that |
| Change one | Edit its files |
| Switch it off or on | `/skills disable`, `/skills enable`, or `PUT http://bot/skills/<id>` with `{"enabled":false}` |
| Remove an installed one | `/skills remove`, or `DELETE http://bot/skills/<id>`. This deletes the folder, so ask first |

Conversations that are running keep the list they started with. A new thread has
the new one.
