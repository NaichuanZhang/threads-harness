# Architecture

How the pieces fit together. `CLAUDE.md` has the implementation-level notes.

## Key Systems

**Soul** — Bot personality defined in `data/SOUL.md`. Hot-reloads on file change. `/soul` shows it and replaces it from an uploaded file.

**Memory** — Hybrid search system. Local markdown files in `data/` indexed with SQLite FTS5 (BM25-ranked; a note needs one of the words of a question, in any English ending, and Chinese, Japanese and Korean are matched by pairs of characters), plus optional mem9 cloud memory for semantic vector search. Both sources are queried in parallel on every `memory_search` call. Queries are sanitized for FTS5 compatibility (special characters like hyphens and colons are handled automatically).

**Sessions** — Per-thread/DM/channel conversation tracking. The context the model reads lives inside its own SDK child process; our `messages` rows are the durable transcript, archived so `get_conversation_history` and `get_conversation_stats` can query across sessions. Those tools, and `get_channel_history` for Discord scrollback, read the current server, or in a DM only that DM. The operator can read everything by asking for it (`scope: "all"`) in their own DM with the bot, and nowhere else. Ordering is handled by the session itself rather than a lock: a message arriving mid-turn is injected into the running turn (see Agent Runtime), so nothing has to wait for a mutex.

**Cron** — Scheduled tasks with three schedule types: one-shot (`at`), interval (`every`), cron expression (`cron`). `agentTurn` jobs run the agent and deliver results inside threads (the agent handles all delivery via tools — no duplicate top-level messages). Each one gets a fresh session in a thread of its own, so a scheduled run starts with clean context and a per-job `/cron set-model` override actually applies. `systemEvent` jobs deliver results directly to the configured channel. A run that fails because there is no connection is tried again, after 30 seconds and then less often, until the next regular run or for at most a day. This does not move the schedule and does not count as a failure. A run is not tried again once its message is on its way, so it is never posted twice. A one-shot job that fell due while the bot was down runs at the next start. One that failed for good is switched off, and `/cron list` shows why. Other jobs are switched off after 3 failures in a row. Hot-reloads `jobs.json` on each tick cycle (up to every 60s) so externally-added jobs are picked up without a restart.

**Skills** — Modular capabilities defined as SKILL.md files with YAML frontmatter. Install one from GitHub or upload a SKILL.md; for a skill that is already there, an upload replaces only that file. One from GitHub is shown to the operator first, who decides, and is installed as it was in that commit; what it replaces is kept in `data/skills/.replaced/`. Uses SDK progressive loading pattern: only skill metadata (name, description, path) is injected into the system prompt; the agent reads full skill content on demand via `read_skill` tool. Skills can include companion files (scripts, references). Managed with the `/skills` command. The ones in `skills/` come with the bot; an installed skill of the same name replaces one.

**Browser** — Optional headless Chromium that a session can drive. A live view shows it and lets a person take over, through short-lived links on the only network port this bot opens.

**Agent Runtime** — Every message and every scheduled `agentTurn` is handled by a [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) session (`src/sdk/`) — one child process per Discord thread, DM or channel, keyed by target id. The tool loop, context compaction and duplicate-call handling are the SDK's; what this repo owns is the Discord side of it. See **Agent Sessions** below. A thread can use OpenAI's Codex instead, or change to it and back: both are behind one interface in `src/providers/`.

**Thread-First Replies** — In guild text channels, every bot response creates a thread on the user's message. No @mention is needed, unless a channel (`/config answer-all enabled:false`) or a server (`mentionOnlyGuildIds`) is set to mentions. Threads the bot opened in such a channel still need none. DMs bypass threading entirely.

**File Attachments** — The agent can send files (PDFs, images, HTML, etc.) to Discord channels via the `send_file` tool. Files up to 20 MB are supported, more in a boosted server.

**Image Support** — When the agent's response contains markdown images (`![alt](url)`), they are automatically extracted and rendered as Discord embeds (for web URLs) or file attachments (for local files). Image markdown is stripped from the text to avoid showing raw URLs.

**Voice Messages** — Discord voice DMs and audio attachments are automatically detected and transcribed, entirely on-device:

- **whisper.cpp** — fully local, a native binary plus a GGML model. Needs no Python, pip, or root, which makes it the only local option on hosts with a broken/absent Python packaging stack. One-time setup: `npm run transcribe:setup` (see [Voice messages](configuration.md#voice-messages)). Override paths with `WHISPER_CPP_BIN` / `WHISPER_CPP_MODEL`, thread count with `WHISPER_CPP_THREADS` (default 4).

The transcribed text is passed to the agent as the message content. If whisper.cpp is unavailable the user gets a friendly message and the logs record why (e.g. `whisper.cpp: binary missing at ...`). Supports OGG, MP3, WAV, M4A, WebM, FLAC, and other common audio formats.

**Agent Sessions** — Every Discord message and every scheduled `agentTurn` is served by a [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) session (`src/sdk/`): one child process per target, keyed by thread / DM / channel id. A top-level message spawns a thread via the normal `createThreadForReply` path and the session keys to that **thread**, so each thread is an isolated session with its own context. Sessions are resumed by SDK session id after a restart, reaped after `SDK_IDLE_MS` (default 30 min) idle, killed by `/stop`, and any child that outlives a hard kill is swept at boot by matching its cwd. If a stored session id can no longer be resumed, the session is cleared, whatever the CLI never answered is replayed, and a fresh one starts rather than every later turn failing.

**Mid-conversation injection** — the SDK prompt is an async iterable, so a message arriving mid-turn is handed to the turn already running instead of queueing behind it. When that happens the bot reacts ↩️ on the message and posts a marker line naming the tool it interrupted, so the transcript shows where the course changed.

**Tools** — an in-process MCP server (`createSdkMcpServer`) bridges `send_message`, `send_file`, `add_reaction`, `ask_user`, `ask_form`, `send_card`, `create_poll`, `poll_results`, `pin_message`, `create_event`, the memory tools, the context tools `get_channel_history` / `create_thread` / `get_conversation_history` / `get_conversation_stats`, `list_threads` / `search_threads` / `who_edited` to find the other threads of a channel, the skill tools `read_skill` / `list_skill_files` (which refuse a disabled skill).

**No sandbox, by operator choice** — `permissionMode: 'bypassPermissions'` with `allowDangerouslySkipPermissions: true`: no permission prompts, no `canUseTool` gate. cwd is the session's own folder under `data/sdk/workspace/sessions/`, or its channel's project, but nothing confines a session to it — paths and shell commands are unrestricted (a session can edit `src/**`, read `.env`, run `git push`) — and the child inherits the **full** environment (`src/providers/claude/env.ts`), so `DISCORD_BOT_TOKEN`, `GH_TOKEN` and every provider key are readable with one `Bash` call. Only convention holds: the system prompt says to change the bot's code on a branch, never in the running checkout — and since `settingSources: ['project']`, the workspace's own `CLAUDE.md` is loaded too, which is where the artifact-placement conventions live (`'user'` is still omitted, so the operator's `~/.claude` settings stay un-inherited). To restore a boundary, filter the child env in `env.ts` and set `permissionMode: 'default'` with a `canUseTool` gate or a `PreToolUse` hook.

**Identity and configuration** — `SOUL.md` and the memory-recall instructions are injected into the system prompt from `src/shared/prompt-fragments.ts`, and a channel prompt (`/config set-prompt`) goes in under a `## Channel Instructions` heading. Both are read at session start, so a change mid-session applies from the next start, also when that resumes the conversation (the replies say so) and both fall back to the parent channel, since the session lives on a thread while those commands write to the channel above it. Model auth arrives with the inherited environment — set `SDK_ANTHROPIC_API_KEY` / `SDK_ANTHROPIC_BASE_URL` to point sessions at a separate key or endpoint.

**Changing the model.** `/model set` saves the choice on the thread, the channel or for everything, and `src/sdk/destination.ts` turns those settings into an agent, a model server and a model. For a conversation that is open there are two ways. Another model of the same agent on the same connection goes into the running agent (`AgentSession.switchModel()`), so nothing is lost. Everything else is a move: agents keep their own records of a conversation and cannot read each other's, and what one API signs, another refuses. So the old conversation is put aside on the thread's settings row (`conversations.ts`), and the new agent gets the text of the thread in front of its first message (`handover.ts`), taken from the bot's own database and capped. When the thread returns, the agent resumes the conversation that was put aside and gets only what it missed. A move waits for the running turn, and messages sent meanwhile wait for the new agent.

**Per-session folders.** Each session owns `data/sdk/workspace/sessions/<channel-id>/`, or `sessions/<parent-id>/threads/<thread-id>/` when the session keys to a thread — nested rather than concatenated, because a thread's snowflake is already globally unique so the parent id buys hierarchy rather than uniqueness. Created on session start with a seeded `CLAUDE.md` (session id, parent, status, notes) that is never overwritten, since it outlives the CLI transcript.

**That folder is the session's cwd**, so artifacts land in it by default instead of by convention, attachments download to `<session-folder>/inbox/`, and `CLAUDE.md` discovery walks up — the session's file and the workspace one load. Notes and `.claude/rules` in the folders above the workspace are left out: the repo's are for developers, and the home folder's are private to the person hosting the bot. So is Claude Code's own memory of the checkout, which is switched off for sessions. A conversation that started before this has them taken out of its stored transcript the next time it is resumed, and keeps everything that was said. Only notes, rules and memory are left out. Claude Code still picks up a `.mcp.json` from every folder above a session and starts its servers, and skills, commands and agents up to the top of the git checkout, or higher when the data folder is not in one. Two consequences were handled with it. The CLI keys transcripts by cwd, so a session id stored before this change points at a directory the CLI no longer reads: `migrateTranscript()` **copies** (never moves) the `.jsonl` and its subagent directory into the new location before a resume, and `session.ts` cross-checks the derived path against `transcript_path` from the init handshake so a wrong derivation is loud rather than silent. And the orphan sweep compares cwd by `root + separator` prefix instead of exactly — every session cwd is now *below* the workspace root, so the old exact match would have swept nothing, while the separator keeps a sibling like `<workspace>-old` from matching.

**A channel's project.** `/config set-project` stores `settings.project` on the channel (`src/sdk/project.ts`). Its threads then work in that folder together, or each in a git worktree at `<session-folder>/worktrees/<repo>`. `src/sdk/work-dir.ts` settles that once, when a conversation starts, and keeps it on the thread as `settings.workDir`, so a changed project moves nobody: a conversation is full of paths, and Claude files its transcript by folder. `/clear` forgets it. Only the agent's cwd moves. Notes and uploads stay in the session's own folder, because in a shared one threads would overwrite each other's, and the system prompt says where they are. When the folder cannot be used, the session says why and does not start, since working elsewhere could change files nobody meant. The orphan sweep cannot know such a session by its cwd, as the person hosting the bot may run Claude Code there too, so the bot puts a mark for its workspace on each CLI's command line.

**Attachments** are handed over as paths, not content blocks: an image or document is downloaded to `data/sdk/workspace/inbox/<messageId>/`, size-capped (`SDK_ATTACHMENT_MAX_BYTES`, default 25 MB) with sanitised filenames, pruned after 24 h (`SDK_INBOX_MAX_AGE_MS`), and its absolute path is appended to the message so the session reads it with its own tools.

**Output and limits** — relayed output goes through a batching queue (`src/sdk/relay-queue.ts`): tool-progress lines are merged on a short debounce and a 5-sends/5s token bucket waits rather than dropping. Each turn ends with a `-# 📊` usage footer (per-turn tokens, cost as the delta of the SDK's cumulative total, latency, how full the conversation is), a failed tool posts `-# ⚠️ <tool> failed`, and an idle reap says so in the channel. A wedged turn is interrupted by a watchdog (`SDK_TURN_TIMEOUT_MS`, default 15 min) rather than killed, so the session stays resumable and you can just say "continue"; `SDK_TURN_MAX_COST_USD` adds a `-# 💸` line when a single turn passes a soft cost cap. Turns are logged like everything else — the user message and one assistant row per turn go into the normal `messages` tables, so `/history`, the archive, `get_conversation_history` and the log viewer all see them — and a session failure goes to the error log. `/interrupt` is the softer sibling of `/stop`: scoped to the channel or thread it is used in, it calls the SDK's native `Query.interrupt()`, aborting the running turn but keeping the child and its context, and its reply names the tool that was in flight. It also clears our pending queue; the shipped CLI does not implement `cancel_queued`, so anything already handed over may still run and is reported back once the CLI advertises `interrupt_receipt_v1`. An interrupt is not a rollback — files written and commands run stay. `/clear`, `/stop` and `/restart` act on the whole channel scope (the channel plus the sessions in threads under it), because sessions key to threads while the commands are usually typed in the parent. `/clear` also resets threads whose session is idle, which would otherwise resume from their stored id. The time of a `/clear` is stored, so the history tools keep leaving out what came before it, after a restart too. Known limit: no message-edit streaming.

**Structured Logging** — Two SQLite-backed log streams for observability:
- **Application log** (`application_log`): General operational events with level (`debug`, `info`, `warn`, `error`), category, and optional metadata.
- **Error log** (`error_log`): Errors with stack traces, categorized for breakdown analysis.

All logging functions (`appLog()`, `errorLog()`) are non-blocking and never throw — errors during log persistence are silently caught. Use `createLogger(category)` for scoped module loggers. `/logs` shows recent entries; old ones are pruned hourly.

**Watchdog Daemon** — Standalone process (`src/daemon/index.ts`) that spawns the bot, monitors health, handles crash recovery with backoff, and sends Discord webhook notifications. Exit code 100 from the bot triggers a deploy-restart (git pull + rebuild) rather than a simple respawn. It reads `.env` again before each start; variables set elsewhere win over it. If `.env` cannot be read then, it logs that and uses the values it read last. Zero imports from the main bot.

**Restart** — The bot can restart itself via the `/restart` command, which also deploys the latest `main`. On restart, a stale instance of the same checkout is automatically detected and killed to prevent duplicate bots. A message that was not answered yet, or that was sent while the bot was down (up to a day, the newest 20), is answered after the start (`src/bot/recovery.ts`). One the agent was already working on is not run again, because part of it may be done: the thread says so, and "continue" picks it up. An idempotent startup script (`start.sh`) handles deploy: `git pull` → install dependencies if needed → build → start. There is no automatic rollback.

## Architecture

```mermaid
graph TB
    subgraph Discord
        DU[Discord Users]
        DG[Discord Gateway]
    end

    subgraph Harness["Threads Harness"]
        subgraph Bot["Bot (discord.js v14)"]
            CL[Client]
            MH[Message Handler]
            SC[Slash Commands]
        end

        subgraph Agent["Agent Runtime (Claude Agent SDK)"]
            PM[submitToSdkSession]
            SP[System Prompt Builder]
            TL[SDK child process<br/>+ MCP tool bridge]
        end

        subgraph Systems
            SOUL[Soul System<br/>SOUL.md]
            MEM[Memory System<br/>FTS5 + mem9]
            SESS[Session Manager<br/>+ Archiving]
            CRON[Cron Service]
            VOICE[Voice Transcription<br/>local whisper.cpp]
            LOG[Structured Logging<br/>App / Error]
        end

        subgraph Storage
            DB[(SQLite)]
            FS[data/ Files]
        end

        BR[Browser, optional<br/>Chromium + live view]
    end

    CLAUDE[Claude API]

    DU <-->|messages + voice| DG
    DG <-->|events| CL
    CL --> MH
    CL --> SC
    MH --> SESS
    SESS --> DB
    MH -->|voice messages| VOICE
    VOICE -->|text| MH
    MH --> PM
    PM --> SP
    SP --> SOUL
    SP --> MEM
    PM --> TL
    TL <-->|prompt + tool results| CLAUDE
    TL -->|memory_search, memory_get| MEM
    TL -->|send_message, send_file, add_reaction, create_thread, ask_user, ask_form| CL
    TL -->|browser_*| BR
    VIEWER[Live view in a web browser] <-->|short-lived link| BR
    MH -->|log| DB
    LOG --> DB
    MEM --> DB
    MEM --> FS
    SOUL --> FS
    CRON -->|agentTurn → thread| PM
    CRON -->|deliver| CL
    CRON --> FS
```

## Data Flow

### Message Flow

```mermaid
sequenceDiagram
    participant U as Discord User
    participant B as Bot
    participant V as Voice Transcription
    participant S as Session Manager
    participant K as SDK Session (child process)
    participant C as Claude
    participant M as Memory
    participant DB as SQLite

    U->>B: Message, DM, or voice message
    B->>B: Filter (bot? channel off? mention needed?)

    opt Voice Message Detected
        B->>V: transcribeAudio(attachment URL)
        V->>V: Download OGG → local whisper.cpp
        V-->>B: transcribed text
    end

    opt Attachments
        B->>B: Download to <workspace>/inbox, append absolute paths
    end

    B->>U: Create thread (top-level messages only)
    B->>S: resolveSession(channel, user)
    S->>DB: lookup / create session row
    B->>DB: log + archive user message

    B->>K: submitToSdkSession(threadId, text, modelOverride?)

    alt No live session
        K->>K: spawn child (cwd data/sdk/workspace, full env, resume stored id)
        K->>K: Build system prompt (soul + memory instructions + skills + channel prompt)
    else Turn already running
        K->>K: Inject into the running turn
        K->>U: ↩️ reaction + "-# steered <tool>" marker
    end

    K->>C: query() — streaming input, bypassPermissions

    loop SDK tool loop
        C-->>K: tool_use: mcp__discordclaw__memory_search
        K->>U: Tool progress line (debounced, 5/5s bucket)
        K->>M: searchMemory(query)
        M->>DB: FTS5 MATCH query (sanitized)
        M-->>K: ranked results
        K->>C: tool_result + continue
    end

    C-->>K: text response + result (usage, cost)
    K->>U: Assistant text, then "-# 📊" usage footer
    K->>DB: log + archive assistant response (one row per turn)
    K->>WS: broadcastLog(entry)

    Note over K: Session stays warm — reaped after SDK_IDLE_MS, or on /stop
```

### Cron Job Execution

```mermaid
sequenceDiagram
    participant T as Timer Loop
    participant CS as Cron Service
    participant ST as Cron Store
    participant R as Cron Route
    participant K as SDK Session
    participant D as Discord

    T->>CS: tick() — check due jobs
    CS->>ST: getJobs() where nextRunAtMs <= now
    CS->>D: fetch the delivery channel (is there a connection?)

    alt agentTurn payload
        CS->>R: planSdkCronRoute(delivery channel, job)
        R-->>CS: session channel + needsThread
        Note over R: null route → throw, so the run record shows it
        CS->>D: ensureThread(job name) if needed
        CS->>K: submitToSdkSession(threadId, prompt, job model?)
        K-->>CS: fire-and-forget (session posts via tools)
    else systemEvent payload
        CS->>CS: log event text
        opt delivery configured
            CS->>D: ensureThread, send(result)
        end
    end

    CS->>ST: updateJobState(lastRun, status)
    CS->>ST: appendRunEntry(history)
    CS->>CS: computeNextRun(), or a retry if there was no connection
    CS->>CS: armTimer()
```

## Project Structure

```
threads-harness/
├── src/
│   ├── index.ts              # Entry point: start all systems, kill stale instances on restart
│   ├── restart.ts            # Shared restart trigger — avoids circular deps
│   ├── setup/                 # `npm run setup`: asks, checks and writes .env and data/config.json
│   ├── bot/                   # Discord bot (discord.js v14)
│   │   ├── client.ts          # Client setup, intents, event routing, DM raw fallback
│   │   ├── messages.ts        # Message pipeline: filter → voice-message transcribe → thread create → session dispatch
│   │   ├── recovery.ts        # After a restart: answers what is unanswered or was missed, reports what was cut off
│   │   ├── model-choices.ts   # The one list of models: autocomplete, and what somebody typed
│   │   ├── model-switch.ts    # /model set for a thread, DM or channel
│   │   ├── model-show.ts      # /model show
│   │   ├── message-ask.ts     # Right-click a message: "Ask about this message"
│   │   ├── suffix.ts          # What the end of a message asks for: `. btw`, `. fork`
│   │   ├── btw.ts             # Side questions: whom a message is for, and /btw
│   │   ├── voice.ts           # Joins the operator's voice channel, /voice join and leave
│   │   ├── voice-setup.ts     # /voice setup: takes the key for voice calls
│   │   ├── voice-secretary.ts # What the bot can do in a voice call: look after threads
│   │   ├── voice-context.ts   # What the voice model is told when it connects
│   │   ├── voice-tools.ts     # Its tools, as it sees them, and which model a task gets
│   │   ├── open-thread.ts     # Opens a thread for a task (/thread, voice)
│   │   ├── thread-target.ts   # Whether somebody can have a thread opened in a channel
│   │   ├── fork.ts            # /fork and `. fork`
│   │   ├── wakes.ts           # /wakes, and what a person who stops an agent puts on hold
│   │   ├── keys.ts            # /keys, and the card and pop-up of an agent that needs a key
│   │   ├── log-message.ts     # Writes what a person said to the conversation tables
│   │   └── commands.ts        # Slash commands: /ping /config /clear /soul /skills /cron /restart /stop /interrupt
│   ├── keys/                  # API keys
│   │   ├── box.ts             # The key box, data/keys/keys.json: names, values, who gets which
│   │   └── found.ts           # Where else there are keys, and which are missing
│   ├── voice/                 # Voice calls
│   │   ├── call.ts            # The bot in a voice channel: listens to one person, plays the replies
│   │   ├── key.ts             # The key: the one from /voice setup, the key box or .env
│   │   ├── realtime.ts        # The conversation with Boson's Higgs Realtime
│   │   └── audio.ts           # Silence after speech, and a reply as Opus packets
│   ├── agent/                 # Tool definitions + session bookkeeping (bridged into SDK sessions)
│   │   ├── tools.ts           # Discord tools (send_message, send_file, add_reaction, get_channel_history, create_thread, ask_user, ask_form)
│   │   ├── questions.ts       # Pending ask_user questions (embed + buttons, answer routing)
│   │   ├── forms.ts           # What a question form (ask_form) looks like, and what its answers say
│   │   ├── ask-form.ts        # Posts a form, waits for it, saves its uploads
│   │   ├── ask-key.ts         # request_key: a card for a key that the agent lacks
│   │   ├── cards.ts           # Messages with a layout (send_card)
│   │   ├── polls.ts           # Discord polls (create_poll, poll_results)
│   │   ├── posts.ts           # Messages, replies, threads and forum posts (send_message, create_thread)
│   │   ├── pins.ts            # Pinned messages (pin_message)
│   │   ├── events.ts          # Scheduled events of a server (create_event)
│   │   ├── files.ts           # Files and voice messages (send_file)
│   │   └── sessions.ts        # Per-thread/DM session tracking + TTL + message archiving
│   ├── audio/                 # Voice message handling
│   │   ├── transcribe.ts      # Voice-message transcription (whisper.cpp) + failure diagnostics
│   │   ├── voice-message.ts   # An audio file as a Discord voice message (ffmpeg)
│   │   └── whispercpp-transcribe.ts # Local whisper.cpp backend (native binary, no Python)
│   │   └── README.md          # What live voice would still need
│   ├── providers/             # The agents that can be behind a conversation, all with one interface
│   │   ├── types.ts           # AgentProvider, AgentSession, AgentEvent: the contract
│   │   ├── registry.ts        # The providers there are
│   │   ├── claude/            # Claude Agent SDK: sign-in, models, session, notes, events, transcripts
│   │   └── codex/             # Codex app-server: sign-in, models, session, events, setup, model servers
│   ├── sdk/                   # The Discord side: one session per thread/DM/channel
│   │   ├── session.ts         # Message queue, relay, usage footer, resume self-heal, idle reap, orphan sweep
│   │   ├── session-prompt.ts  # What an agent is told when a session starts
│   │   ├── destination.ts     # Who answers next: settings → agent, model server, model
│   │   ├── conversations.ts   # A thread's conversations, one per agent: which is current, which goes on
│   │   ├── conversation-store.ts # The same in the database
│   │   ├── handover.ts        # What an agent is told about a conversation it was not part of
│   │   ├── relay-queue.ts     # Batching send queue: debounced merge + 5-per-5s token bucket (no dropped lines)
│   │   ├── attachments.ts     # Downloads Discord attachments into <session>/inbox and hands over paths
│   │   ├── session-dirs.ts    # Per-session folders, CLAUDE.md scaffolding
│   │   ├── project.ts         # A channel's project folder: setting and checks
│   │   ├── work-dir.ts        # Where one thread works: own folder, project folder or git worktree
│   │   ├── git.ts             # Runs git for the bot itself
│   │   ├── bridge.ts          # In-process MCP server re-exporting Discord/memory/skill/history tools
│   │   ├── find-threads.ts    # list_threads, search_threads, who_edited: which threads a session may find
│   │   ├── file-edits.ts      # Notes which files a session edits
│   │   ├── agent-setup.ts     # What an agent is started with, the same for sessions and side questions
│   │   ├── btw.ts             # A side question: its agent, its answer, how it ends
│   │   ├── btw-source.ts      # Which conversation a side question copies, and what it is told
│   │   ├── channel-target.ts  # What a session needs of a Discord channel
│   │   ├── turn-metrics.ts    # A turn's usage as it is stored
│   │   ├── unasked-turn.ts    # Starts a turn that no message asked for: a job's, an app's
│   │   ├── cron-route.ts      # Routes a cron agentTurn to a session: fresh thread, the thread itself, or the DM
│   │   ├── env.ts             # Session settings from the environment
│   │   └── index.ts           # Public surface
│   ├── logging/               # Structured logging system
│   │   ├── logger.ts          # Core: appLog(), errorLog(), createLogger(category) factory
│   │   └── queries.ts         # Read-side: getAppLogs(), getErrorLogs(), error counts, pruning
│   ├── skills/                # Skills management (SDK pattern)
│   │   ├── types.ts           # Skill, SkillMeta, SkillSource types
│   │   ├── store.ts           # Filesystem-based discovery + per-skill .meta.json
│   │   ├── service.ts         # CRUD, GitHub install, prompt generation, file watcher
│   │   └── tools.ts           # read_skill + list_skill_files tool definitions
│   ├── soul/
│   │   └── soul.ts            # Load SOUL.md, file watcher, hot-reload
│   ├── memory/
│   │   ├── memory.ts          # File discovery, FTS5 indexing, BM25 search
│   │   ├── query.ts           # How a question becomes a full-text query
│   │   ├── mem9.ts            # mem9 cloud memory API client (semantic vector search)
│   │   └── tools.ts           # memory_search + memory_get + mem9_store/update/delete tool definitions
│   ├── shared/                # Utilities shared across the runtime and the slash commands
│   │   ├── paths.ts           # Project root resolution
│   │   ├── config.ts          # Loads data/config.json: the only source of ids, hosts and repo URL
│   │   ├── access.ts          # Who may use the bot
│   │   ├── contexts.ts        # Places that share memory, notes and threads with each other only, from data/config.json
│   │   ├── profiles.ts        # What an agent is and may do in a place, from data/config.json
│   │   ├── command-tool.ts    # Tools that are a program of the operator, for agents without a shell
│   │   ├── daily-limit.ts     # How often somebody was answered today
│   │   ├── apps.ts            # Programs that may use the socket, from data/config.json
│   │   ├── app-places.ts      # What apps keep about their places, laid over the config
│   │   ├── thread-events.ts   # Tells the rest of the bot when a turn ended or an agent asks
│   │   ├── mcp-servers.ts     # Extra MCP servers from data/config.json
│   │   ├── model-servers.ts   # Other model servers from data/config.json
│   │   ├── model-label.ts     # How a model is shown: `opus-5-5 · Claude`, or `Claude (proxy)`
│   │   ├── thread-model.ts    # The model of one thread or channel, and the `[model]` prefix
│   │   ├── local-model.ts     # Which model server a conversation runs on
│   │   ├── server-lists.ts    # The models a server lists itself: read and kept
│   │   ├── server-list-refresh.ts # Asks the servers for those lists
│   │   ├── current-env.ts     # .env and the key box as they are now
│   │   ├── json-file.ts       # Small files of the bot's own, mode 0600
│   │   ├── private-files.ts   # Keeps the database private, and says which files with keys are not
│   │   ├── format.ts          # Token/duration formatting for the -# usage footer
│   │   ├── prompt-fragments.ts # Memory-recall prompt text
│   │   ├── discord-utils.ts   # Channel/guild helpers
│   │   ├── short-read.ts      # Another thread in short: prompts and the end of each turn
│   │   └── conversation-history.ts # Conversation history tools + the rule for what a session may read
│   ├── cron/
│   │   ├── types.ts           # Job, schedule, payload, delivery types
│   │   ├── store.ts           # JSON persistence + JSONL run history + hot-reload
│   │   ├── errors.ts          # Which failures are temporary
│   │   ├── deliver.ts         # Checks the channel, posts a systemEvent
│   │   └── service.ts         # Timer loop, execution, retry, auto-disable, thread-only delivery for agentTurn
│   ├── control/
│   │   ├── health.ts          # Bot health: database, Discord, services
│   │   └── server.ts          # Local unix socket: health probe, cron and skill requests, places of apps, apps under /v0/
│   ├── interface/             # The interface for apps (docs/interface.md)
│   │   ├── index.ts           # All of it put together
│   │   ├── routes.ts          # Who answers a request
│   │   ├── request.ts         # What requests have in common: the app, checks, refusals
│   │   ├── wake-routes.ts     # What is open
│   │   ├── places.ts          # Where an app may wake an agent
│   │   ├── place-routes.ts    # Where an app works, and who answers there
│   │   ├── place-store.ts     # The same in the database
│   │   ├── open-list.ts       # The rules: when to wake, ask again, hold or give up
│   │   ├── wake-service.ts    # The clock, Discord and the sessions behind them
│   │   ├── wake-text.ts       # What the agent and the people read
│   │   ├── store.ts           # The lists in the database
│   │   ├── chat-routes.ts     # Events, places, messages and clicks
│   │   ├── events.ts          # Records what happens in the places of apps
│   │   ├── event-store.ts     # The events in the database, and cursors
│   │   ├── message-view.ts    # A message as apps get it
│   │   ├── message-spec.ts    # A message as apps want it
│   │   ├── outbox.ts          # Posts and changes messages, never one twice
│   │   ├── message-store.ts   # The messages of apps in the database
│   │   └── presses.ts         # Clicks on their buttons
│   ├── daemon/                # Watchdog daemon (standalone process)
│   │   └── index.ts           # Spawns bot, health monitoring, crash recovery with backoff
│   └── db/
│       ├── index.ts           # SQLite schema, query helpers
│       └── upgrade.ts         # Columns added to an existing install's tables
├── tests/
│   └── integration/           # Integration tests (vitest)
│       └── boot.test.ts       # Critical boot path: DB, Soul, Memory, Skills, Images, Tools
├── data/                      # Runtime data (gitignored)
│   ├── config.json            # Operator, users, channels, hosts
│   ├── discordclaw.db         # SQLite database
│   ├── SOUL.md                # Bot personality
│   ├── MEMORY.md              # Long-term memory
│   ├── memory/                # Daily memory notes
│   ├── cron/                  # Job store + run history (gitignored)
│   └── skills/                # Installed skills (SKILL.md + companion files)
├── start.sh                   # Production startup: pull → build → start the daemon
├── scripts/mac/               # npm run start:mac: the daemon in a macOS sandbox
├── config.example.json        # Template for data/config.json (who and where)
├── .env                       # Secrets and runtime tuning (template: .env.example)
├── package.json
└── tsconfig.json
```
