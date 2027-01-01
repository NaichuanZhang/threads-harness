# Profiles

An agent of this bot can do everything the bot can: it has a shell, all keys, and your notes. That is
right for you, and wrong for a place where other people write or where work should stay in a box. A
**profile** says what the agent in a place is and has. What it does not say is not there.

- **A helper** answers people who may not use the bot. It has no shell, only the tools you give it.
- **A maker** runs programs in a folder of its own, and sees nothing else of the machine.

## Set one up

In `data/config.json`. A change counts from the next message, also one of the instructions or of a tool: an
agent that still runs with what it had before is ended first. If it was at work, people are told that there was no
answer. The conversation goes on, unless the place had another profile or none before.

```json
"profiles": {
  "helper": {
    "instructions": "profiles/helper.md",
    "shell": "none",
    "tools": ["app:library", "ask_user"],
    "places": ["discord:100000000000000001"],
    "people": ["100000000000000002"]
  }
}
```

| Setting | Meaning |
|---|---|
| `instructions` | A file in `data/`. Who the agent is and what it does. It replaces the soul, the channel's prompt and all notes |
| `shell` | `none`: it runs nothing. `walled`: it runs programs [inside walls](#a-walled-shell). You have to say which |
| `places` | `discord:` and the id of a channel, thread or DM. A channel covers its threads, and a thread can have another profile. Not a whole server or category |
| `people` | Ids of people who may write there although they may not use the bot. They get this agent and nothing else: no commands, no other place |
| `tools` | All it has: `app:<app>` or `app:<app>/<tool>` for [tools of an app](#tools-of-an-app), and of the bot's own `ask_user`, `ask_form`, `add_reaction`, `send_file` and `get_channel_history`. Those reach only the place it is in |
| `skills` | Names of installed skills it may read |
| `model`, `effort` | A Claude model, or a [model server](configuration.md) that speaks Anthropic's protocol. Empty: the usual ones, so `/model set where:everywhere` and `/effort` change them. What you name here, nothing in Discord changes. `/model set` and `/thread model:` are refused there either way, and a message for a server (`[<server>] …`) is not passed on |
| `hosts` | For a walled shell: what its programs may reach, such as `example.com` or `*.example.com`. Empty: nothing |
| `dailyLimit` | Messages a day for each of `people`. Default 30 |
| `quiet` | Leaves out the bot's own lines: what the agent does, the model, the cost, and the reason of an error. On by default where `people` is not empty |
| `notices` | `limit` and `error`: what people read then, in their own language |

## What to know

- **If something is missing, nobody gets an answer.** A file that is not there, a skill that is switched
  off, an app or a tool that is gone, a model that does not exist, a walled shell this machine cannot build, Codex as the agent: people
  read `notices.error`, and `/logs` has the reason. The place never falls back to an agent that can do
  everything. When `config.json` itself cannot be read at a start, no place gets an agent.
- **The agent knows who is speaking.** Before each message stands `operator`, `allowed`, `outsider` or
  `app`, from the id and not from the name, and what outsiders write is quoted. It can still be talked
  into things. So give it only tools with which that does no harm, and let a tool check what matters.
- **It is not told what others post in its place:** messages and clicks of an app, or a file that the agent
  of another thread sent there. So it can ask for something that has long been done. Give it
  `get_channel_history` and say in the instructions when to look, or let a tool say how things stand.
- **Only the person whose message it works on can answer** a question of the agent. When an app or a scheduled
  job woke it, or several people wait for it, everybody who may write there can.
- **It starts anew.** A thread that had an agent before gets a new conversation and another folder. Nothing
  is handed over, in both directions, and a side question or a fork does not take it along either.
- **Your other agents can find these threads,** with what outsiders wrote marked as theirs.
- **Files people send** are in its folder, and it can look at them, also without a shell.
- **The project of a channel does not count.** The agent works in its own folder.
- **Members from [`guestServers`](configuration.md)** get no answer there unless they are in `people`.
- **A thread in [`guestThreads`](configuration.md) keeps the guests' assistant.** Take it out there first.
- **Before you go back to an older version, take `profiles` out.** An older bot does not know the setting,
  refuses the whole file, and then answers nobody.

## Tools of an app

An app is a program on this machine, see [The interface for apps](interface.md). With `tools` in its `needs`
it has something to offer to agents with a profile:

```json
"apps": {
  "library": {
    "needs": ["tools"],
    "tools": [
      {
        "name": "find_loan",
        "description": "Finds a book that the person who is asking has borrowed.",
        "command": ["/usr/bin/node", "/home/bot/library/find-loan.mjs"],
        "input": {
          "number": { "type": "string", "description": "For example A-17", "maxLength": 20 }
        }
      }
    ]
  }
}
```

The command runs as it stands there, without a shell. What the agent fills in is checked and arrives as
JSON on stdin. An input is a `string` (`maxLength`, `enum`) or an `integer` (`min`, `max`), and can be `optional`.
What the program prints goes to the agent, up to 20,000 characters. When it fails, the agent gets the start and
the end of the error, 500 characters in all. It has 60 seconds. Then it is stopped, with everything it started.

**Who is asking comes from the bot, in the environment.** The agent cannot set or change it:

| Variable | Meaning |
|---|---|
| `TH_USER_ID`, `TH_USER_ROLE` | Whose message the agent is working on, and `operator`, `allowed` or `outsider`. Empty when that is nobody, or more than one person at once |
| `TH_PLACE`, `TH_PARENT` | `discord:` and the id of the thread or channel, and of the channel above it |
| `TH_FOLDER` | The agent's folder, with the files in `inbox/` |
| `TH_APP`, `TH_PROFILE` | Names |

```js
let input = "";
for await (const part of process.stdin) input += part;
const { number } = JSON.parse(input);
const { TH_USER_ID } = process.env;
// Look only among this person's books, whatever the agent says.
console.log(TH_USER_ID ? `${number}: due back on Friday.` : "Ask one person at a time.");
```

None of the bot's keys are in the environment. What has to be certain, such as a yes to something that cannot be taken back, does not
belong into a tool: [ask with a button](interface.md#ask-with-buttons), which says who pressed it.

## A walled shell

Programs of the agent see its folder, the skills it was given and the programs of the machine, can write in
that folder only, and reach only the `hosts`. They have no key of the bot, and cannot get to `.env`, the
database, the folders of others, or the bot's socket. Claude's CLI builds the walls:

- **On a Mac** there is nothing to install.
- **On Linux** it needs `bubblewrap` and `socat`: `sudo apt-get install bubblewrap socat`.
- **Ubuntu 24.04 and newer** keep programs from making the walls. When every command of the agent fails with
  `setgroups` or `user namespace`, allow it. This counts for all programs on the machine, so it is your decision:

  ```bash
  echo "kernel.apparmor_restrict_unprivileged_userns=0" | sudo tee /etc/sysctl.d/60-userns.conf && sudo sysctl --system
  ```

  Where the file `/etc/apparmor.d/bwrap-userns-restrict` exists, that profile has to go as well:

  ```bash
  sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict && sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
  ```
- **In the Mac sandbox of [start:mac](mac.md)** it does not work, because a sandbox cannot have another one inside. Nobody
  gets an answer then, and `/logs` says so after the start.
