# Changelog

The features people who use the bot will notice, newest first. There are no version
numbers: `main` is the release, and `/restart` updates a bot that was started with
`./start.sh` or `npm run start:mac`. For every merged change, fixes included, see the
[merged pull requests](https://github.com/NaichuanZhang/threads-harness/pulls?q=is%3Apr+is%3Amerged).

Dates are the day of the merge, Pacific time.

## January 1, 2027

- **Keys without editing files.** An agent that needs an API key asks for it in its thread. You type it into a pop-up, and it goes on. `/keys` shows which keys there are and what is missing. ([#124](https://github.com/NaichuanZhang/threads-harness/pull/124))
- **A model is tried out before you change to it.** `/model set`, `/effort` and the model of a `/cron` job only change after the new one has answered a short question. Otherwise you read why, and everything stays as it was. ([#121](https://github.com/NaichuanZhang/threads-harness/pull/121))
- **More in a voice call.** Have it write to somebody in a channel, which it reads back first, and bring tools of a plugin into the call. ([#120](https://github.com/NaichuanZhang/threads-harness/pull/120))
- **Voice messages in the setup.** `npm run setup` asks for your languages and sets them up. `/config show` says whether they work. ([#118](https://github.com/NaichuanZhang/threads-harness/pull/118))
- **Effort and thinking on model servers.** The config says which levels a model takes, and `/effort` works there. ([#115](https://github.com/NaichuanZhang/threads-harness/pull/115))
- **Another model for guests.** Say which provider answers the members of a guest server, and how hard it thinks, while you go on with your own model in the same channels. ([#119](https://github.com/NaichuanZhang/threads-harness/pull/119), [#70](https://github.com/NaichuanZhang/threads-harness/pull/70))
- **Tidy up a server.** A skill that reads the channels, shows a plan and groups them after your OK. ([#91](https://github.com/NaichuanZhang/threads-harness/pull/91))
- **Drag in the live browser view**, with a mouse and on a phone. ([#116](https://github.com/NaichuanZhang/threads-harness/pull/116))
- **Apps with places of their own.** A program can open threads and channels, keep threads from being hidden, and say who answers in them. ([#110](https://github.com/NaichuanZhang/threads-harness/pull/110), [#112](https://github.com/NaichuanZhang/threads-harness/pull/112), [#113](https://github.com/NaichuanZhang/threads-harness/pull/113), [#114](https://github.com/NaichuanZhang/threads-harness/pull/114))
- **Plugins that keep a program running**, and bring a whole MCP server. ([#111](https://github.com/NaichuanZhang/threads-harness/pull/111))

## December 31, 2026

- **Plugins from GitHub.** Add one by its address. You see its commit and what it runs before you turn it on or take an update. ([#107](https://github.com/NaichuanZhang/threads-harness/pull/107))
- **Plugins that wake an agent.** A plugin can look for work every few minutes. With `ci-watch`, an agent starts when a build of the main branch turns red. ([#104](https://github.com/NaichuanZhang/threads-harness/pull/104))
- **Work that must not mix.** `contexts` in the config puts places into groups that share memory, notes and threads with each other only. ([#105](https://github.com/NaichuanZhang/threads-harness/pull/105))

## December 30, 2026

- **Plugins.** Tools and skills in one folder that you switch on for a channel with `/plugins`. `ci-watch`, which reads failed GitHub builds, comes with the bot. ([#103](https://github.com/NaichuanZhang/threads-harness/pull/103))
- **Skills from GitHub ask first.** The operator sees the commit, the files and what the skill says before it is installed. ([#102](https://github.com/NaichuanZhang/threads-harness/pull/102))
- **Profiles.** A profile in the config limits what the agent in a channel is told and can use, and lets people who may not use the bot write to it there. ([#96](https://github.com/NaichuanZhang/threads-harness/pull/96))
- **Apps in a thread.** A program on the same machine can follow a thread, post in it, and ask with buttons, menus and text boxes. ([#95](https://github.com/NaichuanZhang/threads-harness/pull/95))

## December 29, 2026

- **Guest threads on a model server.** `server` in a guest thread's entry has its guests answered by that server's model. ([#86](https://github.com/NaichuanZhang/threads-harness/pull/86))
- **Apps that wake an agent.** A program on the same machine can hand an agent open work and remind it until the program says it is done. `/wakes` shows what is open. ([#92](https://github.com/NaichuanZhang/threads-harness/pull/92))
- **Threads shared across model servers.** With `shareThreadsAcrossModels`, agents also find threads that ran on another server. ([#90](https://github.com/NaichuanZhang/threads-harness/pull/90))
- **A provider's own list of models.** With `modelList`, the models a model server lists are offered next to the ones you set up. ([#85](https://github.com/NaichuanZhang/threads-harness/pull/85))

## December 28, 2026

- **Hosted open models.** A model server can have several models, and a new or changed key works without a restart. ([#84](https://github.com/NaichuanZhang/threads-harness/pull/84))
- **Skills that come with the bot**, for questions in Discord, scheduled tasks and new skills. It also knows better when to stop and ask. ([#76](https://github.com/NaichuanZhang/threads-harness/pull/76))
- **No mention needed.** The bot answers everything you write in the channels it can see. `/config answer-all enabled:false` limits one to mentions. ([#75](https://github.com/NaichuanZhang/threads-harness/pull/75))
- **Fork into another channel** with `/fork to:`, to plan in one and build in another. ([#74](https://github.com/NaichuanZhang/threads-harness/pull/74))

## December 27, 2026

- **`/autocompact`** sets how full a conversation gets before it is summarised. The line under each answer shows how full it is. ([#69](https://github.com/NaichuanZhang/threads-harness/pull/69), [#73](https://github.com/NaichuanZhang/threads-harness/pull/73))
- **Voice calls.** `/voice join` lets you talk with the bot in a voice channel, and it looks after your threads. Needs a Boson AI key, which `/voice setup` takes. ([#62](https://github.com/NaichuanZhang/threads-harness/pull/62))

## December 26, 2026

- **Guest servers.** Chosen members of a server can chat with the bot, without an agent or tools. ([#57](https://github.com/NaichuanZhang/threads-harness/pull/57))
- **Side questions.** End a message with `. btw`, or use `/btw`, to ask something while the bot works. `. fork` goes on in a new thread. ([#55](https://github.com/NaichuanZhang/threads-harness/pull/55))
- **Codex on your own gateway.** Model servers can speak OpenAI's Responses API. ([#52](https://github.com/NaichuanZhang/threads-harness/pull/52))
- **More of Discord for the agent:** polls, cards with details that fold away, replies, voice messages, forum posts, pins and events. ([#47](https://github.com/NaichuanZhang/threads-harness/pull/47), [#49](https://github.com/NaichuanZhang/threads-harness/pull/49), [#50](https://github.com/NaichuanZhang/threads-harness/pull/50))
- **Ask about any message** from its right-click menu, under Apps. ([#48](https://github.com/NaichuanZhang/threads-harness/pull/48))
- **Threads that find each other.** An agent can list and search the other threads, and see which one edited a file. ([#45](https://github.com/NaichuanZhang/threads-harness/pull/45))
- **Forms.** The bot can ask up to five things at once, file uploads included. ([#44](https://github.com/NaichuanZhang/threads-harness/pull/44))
- **Change the model of a running conversation** with `/model set`, also to another agent or model server. ([#43](https://github.com/NaichuanZhang/threads-harness/pull/43))
- **Nothing lost in a restart.** Messages that came in while the bot was down are answered when it is back. ([#40](https://github.com/NaichuanZhang/threads-harness/pull/40))
- **A channel per project.** `/config set-project` gives a channel's threads one folder, or a git worktree each. ([#39](https://github.com/NaichuanZhang/threads-harness/pull/39))

## December 25, 2026

- **Hosting on a Mac**, in a sandbox that hides your home folder: `npm run start:mac`. ([#32](https://github.com/NaichuanZhang/threads-harness/pull/32))
- **Model servers.** Run threads on a gateway, a hosted provider or a second machine, from the config. ([#29](https://github.com/NaichuanZhang/threads-harness/pull/29))
- **Guided setup** with `npm run setup`. ([#28](https://github.com/NaichuanZhang/threads-harness/pull/28))
- **Codex as a second agent**, on a ChatGPT plan or an OpenAI key. ([#18](https://github.com/NaichuanZhang/threads-harness/pull/18))
- **Cloud accounts.** Claude can run through one, such as Amazon Bedrock. ([#17](https://github.com/NaichuanZhang/threads-harness/pull/17))
- **Removed: the web dashboard.** Most of it is now in Discord commands. ([#14](https://github.com/NaichuanZhang/threads-harness/pull/14))

## December 24, 2026

- **`/effort` and `/cache`** set how hard the model thinks, and how long a conversation stays cached. ([#19](https://github.com/NaichuanZhang/threads-harness/pull/19))

## December 23, 2026

- **Guest threads.** A limited assistant for people who are not on the allowlist. ([#11](https://github.com/NaichuanZhang/threads-harness/pull/11))
- **`/fork`** copies a thread's conversation into a new thread. ([#9](https://github.com/NaichuanZhang/threads-harness/pull/9))
- **Removed: self-evolution.** The bot no longer has tools of its own for changing its code. ([#4](https://github.com/NaichuanZhang/threads-harness/pull/4))
- **First public version:** a thread per conversation, steering in the middle of a task, questions with buttons, a board for subagents, memory, skills, scheduled tasks, a browser you can take over, and voice messages transcribed on your machine.
