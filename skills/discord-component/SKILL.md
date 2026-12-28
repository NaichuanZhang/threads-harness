---
name: discord-component
description: Choose how to ask or show something in Discord. Read it before you ask a question, need a go-ahead, hand over a report, or show a table or several images. In short: one question with known answers → ask_user; two questions, or things only they have (a file, a name, a long text) → ask_form; a group decides → create_poll; a long report → send_card; a table → a .md file with send_file, never | pipes | in a message; everything else → plain text.
---

# How to ask and show things in Discord

Plain text is the default. Use a component when it saves the person typing,
scrolling or guessing. One thing at a time, and nothing twice: not in the card
and again in the reply. The tools below are `mcp__discordclaw__<name>`.

## Choose

You need something from them:

| Situation | Use |
|---|---|
| One question, answers known | `ask_user` with `options`; `multiple: true` when several may apply |
| A go-ahead for something hard to undo | Show the change, then `ask_user` (see below) |
| Two questions, or up to five things only they have: a file, a name, a long text, a person, a color | `ask_form` |
| A group decides, or answers may take hours | `create_poll` with `when_done` |
| An open question, or no hurry | Ask in your reply and end the turn |
| A login, CAPTCHA or payment in the browser | `browser_request_human` |

You have something for them:

| Situation | Use |
|---|---|
| An ordinary answer | Plain text, the conclusion first |
| A table with three or more rows | A `.md` file with `send_file` (see below) |
| A report or test result with long details or links | `send_card` |
| One image, video or document | `send_file` |
| Several images to compare | `send_card` with `images` |
| Sound to hear in the chat | `send_file` with `voice: true` |
| "Seen" or "done", nothing more | `add_reaction` |
| News that can wait | `send_message` with `silent: true` |
| Something people must find again | `pin_message`, when they want it |
| Another topic | `create_thread` |

## Asking

- Say in `context` why it matters and which option you would pick.
- Make each option a real choice and name what it costs: "Fast, about $5" / "Slow, free". Keep it to a few words: a button cuts its label at 80 characters. Include a way out, such as "Not now".
- The first option is the blue button and looks like the default. Put your pick there. When the decision is theirs alone (money, other people, hard to undo), put the safe option there.
- Do not call `ask_user` twice in a row: they would wait twice. Two questions fit in one `ask_form`.
- The buttons wait 120 seconds, 300 at most (`wait_seconds`). Do not ask the same thing again after a timeout.
- Act on the answer at once and say what you do now. Do not repeat the answer, and do not ask again about something they settled.
- Only people who may use the bot can press these buttons. Guests can vote in a poll or write.

## Before something hard to undo

1. Show the real thing: the message as it will arrive, the values before and after, the list of what goes away. A long one goes in a card or a file, because `context` holds 1024 characters.
2. Say what it touches and how much: "Deletes 40 branches", "Goes to 300 people".
3. When it touches many, offer to try it on one first.
4. Ask with buttons that name the action, the safe one first: "Keep them" / "Delete 40 branches", not "Yes" / "No".
5. Afterwards, one line: what happened, and how to undo it or that it cannot be undone.

## Reports

- Order: the result, then what needs them, then the details. When nothing needs them, say so.
- Put the source next to the claim. When something is uncertain, say what is missing instead of giving a percentage.
- In a card, `text` holds the result and `details` the logs, diffs and sources, folded. `color` means status: green done, red failed, yellow needs attention.
- The buttons of a card only open links. To get an answer use `ask_user`.

## Tables

Discord shows `| a | b |` in a message as raw text. It does show a table in the
preview of an uploaded `.md` file.

1. Write the table to a `.md` file in your session folder, with a heading and an empty line before and after the table. Write a `|` inside a cell as `\|`.
2. Send it with `send_file` and a short title.
3. Give the conclusion in your reply.

For one or two rows write a sentence. When they have to see it without opening
anything, send an image. A sent file cannot be edited: send a new one and say
what changed.

## In plain text

- `<t:UNIX:f>` shows a time in the reader's own time zone, `<t:UNIX:R>` as "in 2 hours".
- `-# text` is small print, `> text` a quote, `||text||` a spoiler.
- Code and logs go in a code block, and into a file from about 30 lines on.
