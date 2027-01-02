// One conversation with Claude: one CLI process, for as long as the session lasts.

import path from "node:path";
import { query, type McpServerConfig, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createLogger } from "../../logging/logger.js";
import type { CompactAt } from "../compact-at.js";
import { ConversationGoneError, type AgentEvent, type AgentSession, type StartOptions, type ToolServer } from "../types.js";
import { claudeTuningDefault } from "./auth.js";
import { cliLimits, percentSetting, type CliLimits } from "./compaction.js";
import { buildClaudeEnv } from "./env.js";
import { claudeEvents, summarisedAt, summaryFailure, windowOf } from "./events.js";
import { buildLocalModelEnv, LOCAL_BUILTIN_TOOLS, thinkingEnv } from "./local.js";
import { unwantedNotes } from "./notes.js";
import { dropUnwantedNotes } from "./old-notes.js";
import { ConversationSize } from "./size.js";
import { claudeProjectDir, migrateTranscript } from "./transcripts.js";
import { withinWalls } from "./walls.js";
import { workspaceMark } from "../../sdk/session-dirs.js";

const log = createLogger("claude");

/** The CLI says which messages survive an interrupt only when it lists this. */
const INTERRUPT_RECEIPT = "interrupt_receipt_v1";
/** How long an interrupted turn may take to end. */
const INTERRUPT_WAIT_MS = 10_000;

function mcpServer(server: ToolServer): McpServerConfig {
  return server.type === "in-process" ? server.create() : server;
}

/**
 * `snapshot: false`, because the CLI otherwise records the prompt of the first
 * request and sends that at every resume and in every fork, whatever it is given:
 * a fork was never told that it is one, and a changed soul, channel prompt or
 * skill list never arrived. While nothing changed, the prompt comes out the same
 * without the record, so it is still read from the cache.
 */
function systemPrompt(instructions: string, lean: boolean): Options["systemPrompt"] {
  return lean
    ? { type: "custom", prompt: instructions, snapshot: false }
    : { type: "preset", preset: "claude_code", append: instructions, snapshot: false };
}

/** How long the conversation stays cached. Undefined on a model server, which has no such thing. */
function cacheTtl({ tuning, local, scheduled }: StartOptions): "5m" | "1h" | undefined {
  if (tuning.cache || local) return tuning.cache;
  return claudeTuningDefault("cache", process.env, scheduled).value as "5m" | "1h";
}

/**
 * Also in the environment, see env.ts. The CLI puts the `env` of ~/.claude.json and of
 * settings files over that, but not over this.
 */
const settingsEnv = ({ workspace, local, tuning }: StartOptions): Record<string, string> => ({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  // For the boot sweep: settings are on the command line, where it looks.
  DISCORDCLAW_WORKSPACE: workspaceMark(workspace),
  ...(local ? thinkingEnv(local, tuning.effort) : {}),
});

/** Everything the CLI is started with. Exported for tests. */
export function claudeOptions(options: StartOptions, limits: CliLimits = cliLimits(options)): Options {
  const full = fullOptions(options, limits);
  if (options.isTrial) return trialOptions(full, options);
  return options.walls ? withinWalls(full, { ...options, walls: options.walls }) : full;
}

/** Everything that decides whether a request is accepted stays as it is. One tool, because some models take none. */
const trialOptions = ({ fallbackModel: _other, ...full }: Options, { instructions }: StartOptions): Options => ({
  ...full, systemPrompt: instructions, settingSources: [], tools: ["Read"], persistSession: false, maxTurns: 1,
  // It would also ask for a title of the conversation.
  env: { ...full.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
});

function fullOptions(options: StartOptions, limits: CliLimits): Options {
  const { local, model, instructions } = options;
  const lean = local?.lean === true;
  const promptCacheTtl = cacheTtl(options);
  return {
    // No cloud fallback for a local model: its address is the local server.
    ...(options.fallbackModel && !local ? { fallbackModel: options.fallbackModel } : {}),
    cwd: options.cwd,
    env: buildClaudeEnv({
      overrides: {
        ...(local ? buildLocalModelEnv(local) : { ANTHROPIC_MODEL: model }),
        ...limits.env,
        ...options.env,
        ...options.keys,
      },
    }),
    // Unguarded by operator choice: no permission prompts, no canUseTool.
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    abortController: options.abort,
    // For ConversationSize. Nothing else reads them.
    includePartialMessages: true,
    // The CLI repeats each message once the model gets it, see `taken`.
    extraArgs: { "replay-user-messages": null },
    // 'project' loads the workspace CLAUDE.md and .claude/settings.json — the
    // workspace conventions are written there, and without this the SDK never
    // reads them. 'user' is still omitted, so the operator's own ~/.claude
    // settings stay un-inherited. Lean has no room for either.
    settingSources: lean ? [] : ["project"],
    settings: {
      claudeMdExcludes: unwantedNotes(options),
      env: settingsEnv(options),
      // Of the conversation itself. Subagents, which nobody goes on with, stay at five minutes.
      ...(promptCacheTtl ? { promptCacheTtl } : {}),
      ...limits.settings,
    },
    // For a model server: settingsEnv().
    ...(options.tuning.effort && !local ? { effort: options.tuning.effort } : {}),
    mcpServers: Object.fromEntries(Object.entries(options.tools).map(([name, server]) => [name, mcpServer(server)])),
    ...(lean ? { tools: [...LOCAL_BUILTIN_TOOLS] } : {}),
    systemPrompt: systemPrompt(instructions, lean),
    ...(options.resume ? { resume: options.resume } : {}),
    stderr: (data: string) => {
      const trimmed = data.trim();
      if (trimmed) console.error(`[claude:cli] ${trimmed.slice(0, 500)}`);
    },
  };
}

/**
 * Make a stored transcript reachable from this session's folder. The CLI files
 * transcripts by folder, so one from before sessions had their own is elsewhere.
 * When it has been pruned, the resume fails and says so itself. One from an older
 * version can also hold notes that a new conversation would not get.
 */
function prepareTranscript(sessionId: string, options: StartOptions): void {
  const result = migrateTranscript({ sessionId, toCwd: options.cwd });
  if (result.status === "copied") {
    console.log(`[claude] copied transcript ${sessionId} into ${result.to} (from ${result.from})`);
  } else if (result.status === "failed") {
    console.error(`[claude] could not relocate transcript ${sessionId}: ${result.detail}`);
  }
  if (!result.to) return;
  try {
    dropUnwantedNotes(options, result.to, sessionId);
  } catch (err) {
    log.error(`Could not take notes that are not for it out of conversation ${sessionId}, which may still have them`, err);
  }
}

/**
 * Cross-check where the CLI actually put this session's transcript.
 *
 * `claudeProjectKey()` encodes a rule that is not a documented contract, so a
 * CLI change could silently break the relocation above, and the symptom would be
 * a session quietly losing its history. The handshake tells us the real path, so
 * compare and complain loudly.
 */
function checkTranscriptLocation(actual: unknown, cwd: string): void {
  if (typeof actual !== "string" || actual.length === 0) return;
  const expected = claudeProjectDir(cwd);
  if (path.resolve(path.dirname(actual)) === path.resolve(expected)) return;
  console.error(
    `[claude] transcript path mismatch: CLI wrote ${actual}, expected it under ${expected} — transcripts.ts#claudeProjectKey may be stale`,
  );
}

/** The end of a turn, as far as it is about the messages. */
interface TurnResult {
  user_message_uuids?: string[];
  is_error?: boolean;
  queued_turn_count?: number;
}

export function startClaude(options: StartOptions, run: typeof query = query): AgentSession {
  const { resume, cwd } = options;
  if (resume) prepareTranscript(resume, options);
  let sessionId = resume ?? "";
  let capabilities: unknown[] = [];
  /** A model that has taken over since the last `init`, which would have named it. */
  let switchedTo: string | undefined;
  /** By the name the CLI has for it, and by the one it was asked for. */
  let model: string | undefined;
  let asked = options.model;
  /** `/cache`, `/effort` and `/autocompact` as the CLI has them. */
  let { tuning } = options;
  const size = new ConversationSize();
  /** A summary that no reply has followed yet, so nobody knows how much it left. */
  let summary: { before?: number } | undefined;
  let ready = false;
  let refused = false;
  let interrupted = false;
  /** Messages the CLI was given and has not answered, by id. */
  const unanswered = new Set<string>();
  /** The running turn, and how to say that it is over. */
  let turn: { over: Promise<void>; end: () => void } | undefined;

  const beginTurn = () => {
    let end = () => {};
    const over = new Promise<void>((resolve) => (end = resolve));
    turn ??= { over, end };
  };
  const endTurn = () => {
    turn?.end();
    turn = undefined;
    interrupted = false;
  };

  /**
   * On a model server the `effortLevel` in the settings of a project does not count: it is from
   * when another model worked there, and a server that does not know it refuses every request.
   * Only a running CLI can be told so. Where the levels of the model are known, settingsEnv()
   * has one, and that wins over it.
   */
  const forgetProjectEffort = async () => {
    const { local } = options;
    if (!local || local.lean || local.efforts || options.isTrial) return;
    await stream.applyFlagSettings({ effortLevel: null }).catch((err: unknown) => log.warn(`The project's effort may count: ${String(err)}`));
  };

  async function* messages(): AsyncGenerator<SDKUserMessage> {
    await Promise.resolve(); // `stream` is not there yet
    await forgetProjectEffort();
    for await (const { id, text } of options.messages) {
      beginTurn();
      unanswered.add(id);
      yield { type: "user", uuid: id, message: { role: "user", content: text }, parent_tool_use_id: null, session_id: sessionId } as SDKUserMessage;
    }
  }

  /** The messages a turn has dealt with, now that it is over. */
  const settle = (result: SDKMessage): string[] => {
    const { user_message_uuids: named, is_error, queued_turn_count: queued } = result as TurnResult;
    // A turn that failed before it began names none. A turn that no message started does not either.
    const done = named ?? (is_error && !queued ? [...unanswered] : []);
    return done.filter((id) => unanswered.delete(id));
  };

  const limits = cliLimits(options);
  /** At which percentage the CLI summarises, of the window it has for the model. */
  let { percent } = limits;
  const stream = run({ prompt: messages(), options: claudeOptions(options, limits) });

  /** Takes effect with the next request. Everything in `env` goes along, because this replaces all of it. */
  const withEnv = (next: { percent?: number; tuning?: StartOptions["tuning"] }) => {
    // Of a model server, where the effort is in here too.
    const hasNewEffort = options.local !== undefined && next.tuning !== undefined && next.tuning.effort !== tuning.effort;
    return (next.percent ?? percent) === percent && !hasNewEffort ? {} : { env: { ...settingsEnv({ ...options, tuning: next.tuning ?? tuning }), ...percentSetting(next.percent ?? percent) } };
  };

  /** The percentage for a new `/autocompact`. Throws when only a CLI that starts can have it. */
  const percentAt = (at: CompactAt): number => {
    const next = limits.percentFor(asked, at);
    if (next === undefined || next < limits.leastPercent) throw new Error("Claude's CLI takes this limit only when it starts");
    return next;
  };

  /** Reports a summary once the next reply says what it left, or the turn ends without one. */
  function* reportSummary(after?: number): Generator<AgentEvent> {
    if (summary) yield { type: "compacted", ...summary, ...(after === undefined ? {} : { after }) };
    summary = undefined;
  }

  async function* events(): AsyncGenerator<AgentEvent> {
    try {
      for await (const message of stream) {
        if (message.type === "system" && message.subtype === "init") {
          ready = true;
          // Sent at every turn, also at those no message started: a background
          // subagent that finished, say.
          beginTurn();
          sessionId = message.session_id;
          model = message.model;
          capabilities = (message as { capabilities?: unknown[] }).capabilities ?? [];
          switchedTo = undefined;
          checkTranscriptLocation((message as { transcript_path?: unknown }).transcript_path, cwd);
        }
        if (!ready) {
          // How the CLI refuses a conversation it no longer has. Then it exits.
          refused ||= message.type === "result";
          continue;
        }
        if (size.read(message)) yield* reportSummary(size.tokens);
        if (message.type === "stream_event") continue;
        if (switchedTo && turn) {
          yield { type: "ready", sessionId, model: switchedTo };
          switchedTo = undefined;
        }
        if (message.type === "user" && "isReplay" in message && message.uuid && unanswered.has(message.uuid)) {
          yield { type: "taken", messages: [message.uuid] };
          continue;
        }
        const failure = summaryFailure(message);
        if (failure) log.warn(`Conversation ${sessionId} could not be summarised: ${failure}`);
        if (message.type === "result") yield* reportSummary();
        summary = summarisedAt(message) ?? summary;
        for (const event of claudeEvents(message, { server: options.local, window: options.modelWindows?.[asked], ...tuning })) {
          if (event.type !== "turn-end") {
            yield event;
            continue;
          }
          const usage = event.usage && { ...event.usage, contextTokens: size.tokens, window: windowOf(message, model) };
          // The CLI calls an interrupted turn an error.
          const error = interrupted ? undefined : event.error;
          endTurn();
          yield { ...event, error, usage };
          const answered = settle(message);
          if (answered.length > 0) yield { type: "answered", messages: answered };
        }
      }
    } catch (err) {
      // Any other failure to start passes, and the conversation is still there then.
      if (resume && refused) throw new ConversationGoneError(err instanceof Error ? err.message : String(err), { cause: err });
      throw err;
    } finally {
      endTurn();
    }
  }

  return {
    [Symbol.asyncIterator]: events,
    /**
     * The CLI does not implement dropping what it was already given, so that may
     * still run. It says so only when it knows how.
     */
    async interrupt() {
      const running = turn;
      interrupted = running !== undefined;
      const receipt = await stream.interrupt();
      if (running) {
        await Promise.race([running.over, new Promise((resolve) => setTimeout(resolve, INTERRUPT_WAIT_MS).unref())]);
      }
      // It is still starting, and goes on with what it was given.
      if (!ready) return { stillQueued: [...unanswered] };
      const queued = capabilities.includes(INTERRUPT_RECEIPT) ? receipt?.still_queued : undefined;
      // It can also list what it had queued by itself.
      return { stillQueued: Array.isArray(queued) ? queued.filter((id) => unanswered.has(id)) : [] };
    },
    stopSubagent: (id) => stream.stopTask(id),
    async retune(next) {
      const promptCacheTtl = cacheTtl({ ...options, tuning: next });
      // Null goes back to the model's own default.
      const effortLevel = options.local ? undefined : (next.effort ?? (tuning.effort ? null : undefined));
      const nextPercent = next.compactAt === tuning.compactAt ? percent : percentAt(next.compactAt ?? "usual");
      await stream.applyFlagSettings({
        ...(promptCacheTtl ? { promptCacheTtl } : {}),
        ...(effortLevel === undefined ? {} : { effortLevel }),
        ...withEnv({ percent: nextPercent, tuning: next }),
      });
      percent = nextPercent;
      tuning = next;
    },
    /** Over the CLI's input, so they are on no command line. It adds them to what it has. */
    giveKeys: (keys) => stream.applyFlagSettings({ env: { ...keys } }),
    /** The CLI asks the API about the model first, and uses it from the next request on, also within a turn. */
    async switchModel(next) {
      await stream.setModel(next);
      model = next;
      asked = next;
      switchedTo = next;
      const nextPercent = limits.percentFor(next, tuning.compactAt ?? "usual") ?? percent;
      if (nextPercent === percent) return;
      try {
        await stream.applyFlagSettings(withEnv({ percent: nextPercent }));
        percent = nextPercent;
      } catch (err) {
        // It has the model all the same, and is only summarised a little earlier or later.
        log.warn(`Could not change when a conversation with ${next} is summarised: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
