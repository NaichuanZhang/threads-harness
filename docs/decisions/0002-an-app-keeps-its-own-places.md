# 2. An app keeps its own places

2027-01-01. The first of the gaps in [decision 1](0001-only-through-the-contract.md).

## The problem

An inbox app opens a thread for each customer. For each new one somebody has to edit `data/config.json`:
add the thread to `places` of the app, put it in the customer's context, set the customer's server to
mentions, and choose a model in the thread. An app that does this by itself has to write the bot's config
file and its database.

## Decision

**The operator allows it once, with the need `places`. From then on the app says itself where it works.**

```json
"apps": { "inbox": { "needs": ["wake", "chat", "places"] } }
```

```http
PUT /v0/places
TH-App: inbox

{
  "places": ["discord:100000000000000001", "discord:100000000000000002"],
  "contexts": {
    "customer-17": { "places": ["discord:100000000000000001"] },
    "new-requests": { "places": ["discord:100000000000000030"], "threadsApart": true }
  },
  "answers": { "discord:100000000000000040": "mentions", "discord:100000000000000002": "never" }
}
```

| Part | Meaning |
|---|---|
| `places` | As `places` in the app's entry, and added to those |
| `contexts` | As [`contexts`](../configuration.md#work-that-must-not-mix-contexts) in the config |
| `answers` | How the bot answers people there by itself. `mentions`: only who mentions it, as in a server under `mentionOnlyGuildIds`. `never`: nobody, because the app sees to it |

- **It is always the whole.** The app works it out from its own records, and sends it after each change and
  as often as it likes: the same again does nothing. So nothing can drift apart, and a request that got lost
  is made good by the next.
- **All three parts have to be there,** empty for none. A part that somebody forgot must not look like an
  empty one.
- **It counts at once,** and is kept in the bot's database. `GET /v0/places` returns it.

The model is set for one place, by itself:

```http
PUT /v0/places/discord:100000000000000001/model

{ "model": "work", "effort": "high" }
```

The same as `/model set` and `/effort` in that thread, with all that follows from it: a conversation that is
there moves, and the next agent gets what was written. A person can choose something else afterwards, and
the last one counts. So an app sends it once, when it decides it, and not with its list.

## Nothing that is kept apart gets mixed by a mistake

| What goes wrong | What happens |
|---|---|
| The app's list comes out short | A place stays in the context it was in until another one has it. To let it go, the app names it in `released` |
| The app's entry, or the need, is taken out of the config | Its `places` no longer count. `contexts` and `answers` stay until the operator removes them: `DELETE /places/<app>` on the control socket |
| What is stored cannot be read | Nobody gets an agent, as when the config cannot be read, until the app says it again or the operator removes it |
| A thread gets another context while its agent is there | The tools go by the new one at once. An agent that waits is ended before its next message; one that works finishes first |
| A thread that was on its own (`threadsApart`) gets a context to share | What its agent wrote into its memory goes along, when the next agent starts there. When it was the wrong one, it goes on to the next |
| An older bot gets this config | It does not know the need, refuses the file and starts nobody, as long as the config still has one of `contexts` or `profiles` |

## Who wins

- **The closest place, whoever wrote it:** a thread's own entry, then its channel's, then its server's. As
  before.
- **For one and the same place the operator.** Where the config has it in another context, the app's is
  ignored, and the answer says so under `problems`. The rest counts: one mistake must not keep the next
  customer out.
- **A context with the same name as one in the config is that one,** with the places of both. So the
  operator can add a channel of their own to what an app keeps together. `threadsApart` in either counts.
- **Between two apps the first one.** The same place in a context of both, or the same name for a context, is
  refused, and nothing of the request counts. Two programs that claim one customer are for a person to sort out.
- **`answers` only makes the bot quieter.** The strictest of what is said about a thread, its channel and its
  server counts. It does not stop the wakes of the app that said it.

## What stays with the operator

- **Who may use the bot:** the allowlist, guests, and who may write to an agent with a profile.
- **Tools of an app, and profiles:** commands that the bot runs, and limits that hold against strangers.
  Whoever sets up the machine should have read them.
- **How often an app may wake** (`wakesPerHour`).

## What else was thought of

- **One request for each place.** Smaller, but the app then has to remember what it once said, and a request
  that got lost stays lost. The open lists work with the whole, and that has held up.
- **Names of contexts with the app's name in front.** Then no two could ever be the same. But the name is also
  the folder of the memory: what moves between the config and an app would lose it.
- **The model as a default in the same list,** below what a person chose in the thread. Then an app could
  never move a conversation that is there, and there would be a fifth level in the order that decides who
  answers. Setting it as a person does needs no new rule.
- **A list of servers in which the app may do this.** An entry is no wall: whoever can open the socket could
  write the config file as well. A limit that keeps nobody out only costs an edit for each new server.
- **Asking the operator for each place.** That is the edit by hand again, as a click.

## How it was decided

Three reviews of the first draft, before any code: for isolation, for an author who knows nothing of this
bot, and for the first program that is to use it. They changed the parts about short lists, running agents,
conflicts, and the way back. Four more reviews of the code, each finding checked by somebody else, changed what
happens to memory that went to the wrong context, and to requests that wait while a place is added.
