# 4. Apps reach Discord through the bot

2027-01-01. Gap 4 in [decision 1](0001-only-through-the-contract.md).

## The problem

An app that keeps its own places could not open a thread there, look which channels a server has, or see one message
by its id. So it took the bot's token out of `.env` and asked Discord by itself. Then two programs have the same
account: each counts Discord's limits for itself, the bot does not know which messages are the app's, and the app
breaks with every change of where the token is.

And nobody could say that a thread has to stay. Discord hides it from the list after a week without a message, and
closes it later, also when a customer still waits for something there.

## Decision

**What an app needs of Discord is in the interface, in the interface's own words.** No request is handed on as it is.

- **Threads are opened as messages are posted:** under an id of the app's own, and the same again does nothing. Discord
  takes no nonce for a thread, but lists all open ones, so after a lost answer the bot looks there before it asks again.
- **`keepOpen` is part of the list of places,** because it is true of a place for as long as the app says so, like the
  rest of that list. The bot opens the thread again when Discord says that it was closed, and sees to it that it is not
  hidden.
- **The sign of life is a change of settings, not a message.** Discord counts another "hide after" time as activity
  (tried on 2027-01-01: it moves `archive_timestamp`, and setting the same time again does not). Nobody gets a
  notification, and nothing is left in the thread.
- **Locking ends it.** Otherwise a person could not close such a thread at all.
- **Servers can be looked at with the need `places`,** all that the bot is in. An app that says itself where it works has to
  find these places first.
- **Notes for an agent need `wake`,** because that is what stands for telling an agent what to do.
- **A message that is there can become the app's** (`adopt`). Without that, an app that used the token until now could never
  change its old messages or answer their buttons.

## What else was thought of

- **Handing on any request to Discord.** Quick to build, and then the interface is Discord's: nothing could be checked, no
  other chat could ever be behind it, and a lost answer would be the app's problem again.
- **Keeping every thread open that the bot made.** A server can have 1,000 open threads, and most are finished when nobody
  writes any more. Who waits is known to the app.
- **`keepOpen` as a request for one thread.** One that got lost would stay lost, see [decision 2](0002-an-app-keeps-its-own-places.md).

`keepOpen` has a column of its own in the database. A version of the bot from before could not read the list of places
otherwise, and would then start no agent at all.

## How it was decided

Three reviews of the code, each finding checked by somebody else. They found that an open thread is hidden long before it is
closed, that a lost connection left threads closed, and that notes did not reach an agent in a project folder.
