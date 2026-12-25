// ---------------------------------------------------------------------------
// Claude Agent SDK sessions bound to a Discord channel
//
// This is the bot's only agent runtime: every channel, thread and DM is served
// by one long-lived SDK session, as is every cron agent turn. The prompt is an
// async
// iterable (streaming input mode), which is what lets a new Discord message be
// injected while a turn is already running — the thing our own agent loop
// cannot do today.
//
// Boundaries: effectively none, by operator choice.
//   - cwd is data/sdk/workspace/, but nothing confines the session to it
//   - the child inherits the full process environment, secrets included
//     (see env.ts) — an SDK session can read DISCORD_BOT_TOKEN, GH_TOKEN and
//     every provider key straight out of its own env
//   - permissionMode is 'bypassPermissions' (allowDangerouslySkipPermissions):
//     tool calls are NOT gated by permission prompts or a canUseTool hook, so
//     an SDK session can reach the repo, git and credential files.
//   To restore guard rails: filter the child env in env.ts, and set
//   permissionMode 'default' with a canUseTool gate or a PreToolUse hook.
// ---------------------------------------------------------------------------

import { isMentionOnlyGuild } from "../shared/access.js";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { getAppConfig } from "../shared/config.js";
import { resolveMcpServers } from "../shared/mcp-servers.js";
import { connectMcpServers } from "./shared-mcp.js";
import { DATA_DIR, PROJECT_ROOT } from "../shared/paths.js";
import { getChannelConfig, getThreadIds, setChannelConfig, addMessage } from "../db/index.js";
import type { ChannelConfig } from "../db/index.js";
import { getSelectedModel, resolveFallbackModel, resolveModel } from "../shared/models.js";
import { modelFamilyEmoji, shortModelName } from "../shared/model-router.js";
import { maybeTitleThread } from "../shared/thread-title.js";
import { decideTurnModel } from "./turn-model.js";
import { broadcastLog } from "../gateway/server.js";
import { sendChunked } from "../shared/discord-utils.js";
import { fmtDuration, fmtTokens } from "../shared/format.js";
import { buildSdkEnv, pickSdkEnv } from "./env.js";
import {
  SDK_SESSIONS_DIR,
  claudeProjectDir,
  ensureSdkSessionDir,
  migrateTranscript,
  sdkSessionDir,
} from "./session-dirs.js";
import { FORKED_FROM_SETTING, buildForkPrompt } from "./fork.js";
import { findOrphans, linuxProcSource } from "./orphan-sweep.js";
import { createBridgeMcpServer } from "./bridge.js";
import { closeBrowserFor } from "../browser/manager.js";
import { SdkRelayQueue } from "./relay-queue.js";
import {
  ActivityTracker,
  DEFAULT_PROGRESS_MODE,
  getProgressMode,
} from "./activity.js";
import type { ProgressMode } from "./activity.js";
import type { EditableHandle } from "./relay-queue.js";
import {
  applyTaskEvent,
  boardView,
  emptyBoard,
  findTask,
  liveTaskIds,
  renderBoard,
  renderCompletionReport,
  steerMessageText,
  taskEventFromSdk,
} from "./subagent-board.js";
import type { BoardState, SubagentTask, TaskEvent } from "./subagent-board.js";
import { getSkillService } from "../skills/service.js";
import { getSoul } from "../soul/soul.js";
import { cancelQuestionsFor } from "../agent/questions.js";
import { createLogger } from "../logging/logger.js";
import {
  MEMORY_RECALL_INSTRUCTIONS,
} from "../shared/prompt-fragments.js";
import { computeTurnCost } from "./turn-cost.js";
import { sessionTuning, type SessionTuning } from "./tuning.js";
import {
  LOCAL_BRIDGE_TOOLS,
  LOCAL_BUILTIN_TOOLS,
  LOCAL_SERVER,
  buildLocalModelEnv,
  getModelServer,
  modelServerNote,
  resolveServerName,
  serverCost,
  type ModelServer,
} from "../shared/local-model.js";

// ---------------------------------------------------------------------------
// Paths & constants
// ---------------------------------------------------------------------------

const log = createLogger("sdk");

/** Root for SDK session state. */
export const SDK_DIR = path.join(DATA_DIR, "sdk");

/** Sandboxed working directory handed to SDK sessions. */
export const SDK_WORKSPACE_DIR = path.join(SDK_DIR, "workspace");

/** The bot's own developer docs, which sessions read only when they need them. */
const REPO_AGENT_DOCS = ["CLAUDE.md", "AGENTS.md"].map((name) => path.join(PROJECT_ROOT, name));

// Per-session folders live in their own module (pure path helpers, no db
// import); re-exported here so existing callers keep one import site.
export { SDK_SESSIONS_DIR, ensureSdkSessionDir, sdkSessionDir };

/** Idle timeout — a session with no traffic for this long is torn down. */
const SDK_IDLE_MS = Number(pickSdkEnv(process.env, "IDLE_MS") || 30 * 60 * 1000);

/** How often to check for idle sessions. */
const IDLE_SWEEP_INTERVAL_MS = 60_000;

/** Max characters of a tool input we echo into the channel. */
const TOOL_PREVIEW_CHARS = 160;

/**
 * How long a single turn may run before it is interrupted. A wedged turn used
 * to hang forever with the typing indicator on and no way back except /stop.
 * Interrupt, not kill: the child and its context survive, so "continue" works.
 */
const SDK_TURN_TIMEOUT_MS = Number(
  pickSdkEnv(process.env, "TURN_TIMEOUT_MS") || 15 * 60 * 1000,
);

/**
 * Soft per-turn spend warning (USD). 0 disables. Purely advisory — a session
 * never refuses to run because of cost, it just says so in the channel.
 */
const SDK_TURN_MAX_COST_USD = Number(pickSdkEnv(process.env, "TURN_MAX_COST_USD") || 0);

/** Reaction dropped on a message that steered a turn already in flight. */
const STEER_EMOJI = "↩️";

/** Max characters of a failed tool result we echo into the channel. */
const TOOL_ERROR_CHARS = 200;

/** How many tool_use ids we keep around to label their results. */
const TOOL_NAME_CACHE_LIMIT = 64;

/**
 * How many user messages we keep for replay. Only used when a resume fails
 * before the session produced anything, so the queue is short by definition.
 */
const REPLAY_LIMIT = 20;

/** Earlier boards kept editable so background subagents can still report in. */
const MAX_LIVE_BOARDS = 4;

// ---------------------------------------------------------------------------
// Channel config helpers
// ---------------------------------------------------------------------------

/**
 * Persist the SDK session id so we can `resume` after a restart. The parent goes
 * with it: that is how a reset in the channel finds this thread once its session
 * is no longer running.
 */
function saveSdkSessionId(channelId: string, parentId: string | null, sdkSessionId: string): void {
  const config = getChannelConfig(channelId);
  const settings: Record<string, unknown> = {
    ...(config?.settings ?? {}),
    sdkSessionId,
  };
  setChannelConfig(channelId, { settings, ...(parentId ? { parentId } : {}) });
}

/**
 * Forget the stored SDK session id. Called when the CLI cannot resume it —
 * otherwise the stale id is passed forever and every turn in that thread dies
 * on the same error.
 */
function clearSdkSessionId(channelId: string): void {
  const config = getChannelConfig(channelId);
  const settings: Record<string, unknown> = { ...(config?.settings ?? {}) };
  delete settings.sdkSessionId;
  // The cost baseline belongs to that session; a fresh one counts from 0.
  delete settings.sdkCostUsd;
  // A fork that lost its copied conversation is an ordinary thread.
  delete settings[FORKED_FROM_SETTING];
  setChannelConfig(channelId, { settings });
}

/**
 * Persist the last cumulative `total_cost_usd` so a resumed child (whose
 * cumulative includes the resumed transcript) is diffed against it rather
 * than against 0. See `turn-cost.ts`.
 */
function saveSdkCostBaseline(channelId: string, costUsd: number): void {
  const config = getChannelConfig(channelId);
  setChannelConfig(channelId, {
    settings: { ...(config?.settings ?? {}), sdkCostUsd: costUsd },
  });
}

function loadSdkCostBaseline(channelId: string): number {
  const value = getChannelConfig(channelId)?.settings?.sdkCostUsd;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Read a previously stored SDK session id for this channel. */
export function loadSdkSessionId(channelId: string): string | undefined {
  const value = getChannelConfig(channelId)?.settings?.sdkSessionId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// ---------------------------------------------------------------------------
// Minimal Discord channel surface we need
// ---------------------------------------------------------------------------

export interface SdkChannelTarget {
  id: string;
  send: (content: string) => Promise<unknown>;
  sendTyping?: () => Promise<void>;
  /**
   * Parent channel when this target is a thread. A session is keyed to the
   * thread, but every channel-level command (`/clear`, `/interrupt`) and every
   * channel-level setting lives on the parent — without this link those
   * commands could only find a session when typed inside the thread.
   */
  parentId?: string | null;
  /** Server the channel is in. Discord channel objects already carry it. */
  guildId?: string | null;
  /** The person on the other side of a DM. Discord DM channels already carry it. */
  recipientId?: string | null;
}

export interface SdkIncomingMessage {
  text: string;
  userId: string;
  userName: string;
  /**
   * Conversation-row id (from `resolveSession`) this turn belongs to. When set,
   * the session writes one assistant row per turn so these conversations land in
   * the same archive/history as every other channel. Absent = no logging.
   */
  logSessionId?: string;
  /** Channel name, for the log-viewer broadcast only. */
  channelName?: string;
  /**
   * Best-effort reaction hook on the Discord message this came from. Used to
   * mark a message that landed mid-turn; absent when the caller has no message
   * to react to.
   */
  react?: (emoji: string) => Promise<unknown>;
  /**
   * Model for this session, used only when the session is created (the child's
   * model is fixed once it spawns). Cron jobs carry a per-job override; without
   * this the override was logged and thrown away.
   */
  modelOverride?: string;
}

/** Outcome of interrupting an SDK session's current turn. */
export interface SdkInterruptResult {
  /** True when the SDK accepted the interrupt. */
  ok: boolean;
  /** How many of our own queued messages were discarded. */
  dropped: number;
  /** Short name of the tool that was in flight, when there was one. */
  lastTool: string | null;
  /**
   * Uuids the CLI says will still run despite the interrupt. Always empty when
   * the CLI does not advertise the `interrupt_receipt_v1` capability.
   */
  stillQueued: string[];
}

// ---------------------------------------------------------------------------
// Small relay helpers
// ---------------------------------------------------------------------------

/** Coerce an unknown JSON number to a finite number, defaulting to 0. */
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * The model that did most of the talking in a turn, from the SDK's per-model
 * usage map. Subagents can add entries, so pick the busiest rather than the
 * first.
 */
function primaryModel(modelUsage: unknown): string | null {
  if (!modelUsage || typeof modelUsage !== "object") return null;
  let best: string | null = null;
  let bestTokens = -1;
  for (const [model, usage] of Object.entries(modelUsage as Record<string, unknown>)) {
    const tokens = num((usage as Record<string, unknown> | null)?.outputTokens);
    if (tokens > bestTokens) {
      bestTokens = tokens;
      best = model;
    }
  }
  return best;
}

/** One-line summary of a failed tool_result's content, for the channel. */
function summariseToolResult(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        const p = part as Record<string, unknown>;
        return p && p.type === "text" && typeof p.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join(" ");
  }
  return text.replace(/\s+/g, " ").trim().slice(0, TOOL_ERROR_CHARS);
}

/**
 * Send a structured payload through a channel target. Real targets are
 * discord.js channels whose `send` takes message options too; the interface
 * only promises text so test fakes stay one-liners.
 */
function sendPayloadTo(target: SdkChannelTarget, payload: unknown): Promise<unknown> {
  const send = target.send as unknown as (payload: unknown) => Promise<unknown>;
  return send.call(target, payload);
}

/** A status-line message: plain text, never pinging anyone. */
function statusPayload(content: string): { content: string; allowedMentions: { parse: never[] } } {
  return { content, allowedMentions: { parse: [] } };
}

async function editPayload(message: unknown, payload: unknown): Promise<unknown> {
  const edit = (message as { edit?: (payload: unknown) => Promise<unknown> } | null)?.edit;
  if (typeof edit !== "function") throw new Error("sent message is not editable");
  return edit.call(message, payload);
}

/** Append the subagent tally to the usage footer, or stand alone without one. */
export function foldSubagentReport(footer: string | null, report: string | null): string | null {
  if (!report) return footer;
  if (!footer) return `-# 🤖 ${report}`;
  const [first, ...rest] = footer.split("\n");
  return [`${first} · ${report}`, ...rest].join("\n");
}

/** Outcome of stopping one subagent. */
export type SdkSubagentStopResult = "stopped" | "not_running" | "failed";

interface SubagentBoardMessage {
  handle: EditableHandle;
  taskIds: Set<string>;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export class SdkSession {
  readonly channelId: string;
  /** Parent channel when this session is keyed to a thread. */
  parentId: string | null;
  /** Model for the child, captured from the first message (see submit()). */
  private modelOverride: string | undefined;

  private target: SdkChannelTarget;
  private abortController = new AbortController();

  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private started = false;
  /** Decided once per child in buildOptions(): local-model lean mode. */
  private local: ModelServer | undefined;
  /** Local and lean (short prompt, minimal tools) — below 64K context by default. */
  private lean = false;

  private turnActive = false;
  /** Watchdog for the turn in flight — see SDK_TURN_TIMEOUT_MS. */
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  private typingTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivityAt = Date.now();
  private lastUserId: string | undefined;
  private sdkSessionId: string | undefined;
  private loop: Promise<void> | null = null;

  /** Short name of the most recent tool call, for steer/interrupt markers. */
  private lastToolName: string | null = null;
  /** True once the running turn has relayed anything to the channel. */
  private sawTurnOutput = false;
  /** How many times the running turn has been steered mid-flight. */
  private steerCount = 0;
  /** `/progress` mode for the running turn; read lazily, reset in endTurn(). */
  private turnProgressMode: ProgressMode | null = null;
  /** Concise mode: the live status line for the current stretch of tool work. */
  private activity: { tracker: ActivityTracker; handle: EditableHandle } | null = null;

  /** `/cache` and `/effort` as this child runs them. */
  private tuning: SessionTuning = {};

  /** Live SDK query handle — needed for native interrupt(). */
  private stream: Query | null = null;
  /** Capabilities advertised by the CLI in the system/init message. */
  private capabilities: string[] = [];

  /** True once the CLI has handshaked — tells a resume failure from a real one. */
  private sawInit = false;
  /**
   * Model the child reports in its `system/init` handshake — what is actually
   * running, not what we asked for. Null until the handshake lands and reset
   * whenever a new child spawns, so it can never carry a stale value across a
   * resume or an escalate-restart. Every model indicator reads this field only.
   */
  private activeModel: string | null = null;
  /** `message.model` of each main-agent assistant reply this turn; reset in endTurn(). */
  private turnModels: string[] = [];
  /**
   * React callbacks for messages submitted before the handshake reported the
   * model. Drained (and reacted) the moment `activeModel` is known.
   */
  private pendingModelReacts: Array<(emoji: string) => Promise<unknown>> = [];
  /** Messages handed to the CLI but not yet answered, for resume replay. */
  private pendingReplay: SDKUserMessage[] = [];
  /** Conversation row + channel name for logging, from the latest message. */
  private logSessionId?: string;
  private logChannelName?: string;
  /** Assistant text relayed so far this turn, joined into one row at `result`. */
  private turnText: string[] = [];
  /** tool_use id -> short tool name, so we can label failed results. */
  private toolNames = new Map<string, string>();
  /** Cost the last result reported — the SDK's total is cumulative. */
  private lastCostUsd = 0;

  /** Order-preserving, rate-limited outbound relay to the channel. */
  private outbound: SdkRelayQueue;

  /** Every subagent this session has seen (bounded inside the reducer). */
  private tasks: BoardState = emptyBoard();
  /** This turn's board message, created on the first task event. */
  private board: SubagentBoardMessage | null = null;
  /** Earlier boards still showing live tasks. */
  private pastBoards: SubagentBoardMessage[] = [];
  /** Tasks shown on this turn's board, for the footer report. */
  private turnTaskIds = new Set<string>();

  constructor(target: SdkChannelTarget) {
    this.channelId = target.id;
    this.parentId = target.parentId ?? null;
    this.target = target;
    // Reads this.target on every send, so a re-fetched channel object is picked
    // up without rebuilding the queue.
    this.outbound = new SdkRelayQueue({
      send: (text) => sendChunked(this.target, text),
      sendPayload: (payload) => sendPayloadTo(this.target, payload),
      editPayload,
      onError: (err) =>
        console.error(
          `[sdk] failed to send to ${this.channelId}:`,
          err instanceof Error ? err.message : err,
        ),
    });
  }

  /**
   * Who the session is talking to right now. Handed to the MCP bridge as a
   * function so `ask_user` mentions track the
   * current speaker instead of freezing on whoever opened the session.
   */
  private currentUserId = (): string | undefined => this.lastUserId;

  /** Absolute path to the folder this session owns. */
  private sessionDir(): string {
    return sdkSessionDir(this.channelId, this.parentId);
  }

  /**
   * Make the stored transcript reachable from this session's cwd.
   *
   * The CLI keys transcripts by cwd, so an id saved while every session shared
   * the workspace root points at a directory the CLI no longer consults. Copy
   * it across before resuming; if it has already been pruned, say nothing and
   * let run()'s bad-resume path handle the failure as it always has.
   */
  private ensureTranscriptVisible(sessionId: string): void {
    const result = migrateTranscript({
      sessionId,
      toCwd: this.sessionDir(),
    });
    if (result.status === "copied") {
      console.log(
        `[sdk] copied transcript ${sessionId} into ${result.to} (from ${result.from})`,
      );
    } else if (result.status === "failed") {
      console.error(
        `[sdk] could not relocate transcript ${sessionId}: ${result.detail}`,
      );
    }
  }

  /** Wall-clock ms since the last message in either direction. */
  get idleMs(): number {
    return Date.now() - this.lastActivityAt;
  }

  /** True while a turn is running. */
  get isBusy(): boolean {
    return this.turnActive;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get guildId(): string | null {
    return this.target.guildId ?? null;
  }

  /**
   * Switch to the current `/cache` and `/effort`. Null when nothing changes for
   * this session. A value can be replaced mid-session, but not taken back: the
   * CLI then returns to what the child was started with, so clearing one needs
   * a new child.
   */
  async applyTuning(): Promise<"updated" | "reopen" | "later" | null> {
    if (this.local || this.closed || !this.stream) return null;
    const want = sessionTuning(this.channelId, this.parentId);
    const { cache, effort } = this.tuning;
    if (want.cache === cache && want.effort === effort) return null;
    if ((cache && !want.cache) || (effort && !want.effort)) return this.isBusy ? "later" : "reopen";
    try {
      await this.stream.applyFlagSettings({
        ...(want.cache ? { promptCacheTtl: want.cache } : {}),
        ...(want.effort ? { effortLevel: want.effort } : {}),
      });
      this.tuning = want;
      return "updated";
    } catch (err) {
      log.warn("Could not change session settings while running", { channelId: this.channelId, error: String(err) });
      return this.isBusy ? "later" : "reopen";
    }
  }

  /** Refresh the channel object (it can be re-fetched between messages). */
  setTarget(target: SdkChannelTarget): void {
    this.target = target;
    if (target.parentId !== undefined) this.parentId = target.parentId;
  }

  /**
   * Enqueue a Discord message for the session. Safe to call while a turn is
   * already running — that's the mid-conversation injection path.
   */
  submit(message: SdkIncomingMessage): void {
    if (this.closed) return;
    this.lastActivityAt = Date.now();
    this.lastUserId = message.userId;
    // Only meaningful before the child spawns — its model is fixed after that.
    if (!this.started && message.modelOverride) {
      this.modelOverride = message.modelOverride;
    }
    if (message.logSessionId) this.logSessionId = message.logSessionId;
    if (message.channelName) this.logChannelName = message.channelName;

    // A steer is a message that lands after the turn already started talking.
    // Messages fired back-to-back before any output are just batched input, so
    // they are deliberately not marked.
    const steered = this.turnActive && this.sawTurnOutput;

    const prefixed = `[${message.userName}]: ${message.text}`;
    this.queue.push({
      type: "user",
      message: { role: "user", content: prefixed },
      parent_tool_use_id: null,
      session_id: this.sdkSessionId ?? "",
    } as SDKUserMessage);

    this.beginTurn();
    this.markModel(message.react);

    const wake = this.wake;
    this.wake = null;
    wake?.();

    if (steered) {
      this.steerCount += 1;
      void this.markSteer(message);
    }

    if (!this.started) {
      this.started = true;
      this.loop = this.run().catch((err) => {
        console.error("[sdk] session loop crashed:", err);
      });
    }
  }

  /**
   * Mark the user's message with the glyph of the model handling it. The glyph
   * comes from `activeModel` — the handshake-reported id — never from config.
   * Before the first handshake the model is genuinely unknown, so the react is
   * parked and applied by `reportModel()` once the child says what it is.
   */
  private markModel(react: SdkIncomingMessage["react"]): void {
    if (!react) return;
    if (this.activeModel === null) {
      this.pendingModelReacts.push(react);
      return;
    }
    void react(this.modelEmoji()).catch(() => {
      // Reactions are cosmetic — a missing permission must not break the turn.
    });
  }

  /**
   * Called on every `system/init`: record the model the child reports, tell the
   * channel, and flush any reactions parked before the handshake. The CLI sends
   * `init` again at every turn, so the channel hears of a new child or a new
   * model only.
   */
  private reportModel(model: unknown): void {
    const before = this.activeModel;
    this.activeModel = typeof model === "string" && model ? model : null;
    const label = this.activeModel ? `\`${shortModelName(this.activeModel)}\`` : "unknown";
    if (!before || before !== this.activeModel) {
      this.say(
        this.local
          ? `-# ${this.local.emoji} running ${this.local.name === LOCAL_SERVER ? "locally on" : `on ${this.local.name},`} ${label} (${this.local.baseUrl}) — ${this.lean ? "lean mode, no skills" : "full tools"}`
          : `-# ${modelFamilyEmoji(this.activeModel)} running on ${label}`,
      );
      console.log(`[sdk] ${this.channelId} running on ${this.activeModel ?? "unknown"}`);
    }
    const parked = this.pendingModelReacts;
    this.pendingModelReacts = [];
    for (const react of parked) {
      void react(this.modelEmoji()).catch(() => {});
    }
  }

  /** Model the running child reported, or null before/without a handshake. */
  get model(): string | null {
    return this.activeModel;
  }

  /**
   * Visualise a mid-turn steer: react on the message that cut in, then drop a
   * subtle marker line so the transcript shows where the course changed and
   * what was in flight at the time.
   */
  private async markSteer(message: SdkIncomingMessage): Promise<void> {
    try {
      await message.react?.(STEER_EMOJI);
    } catch {
      // Reactions are cosmetic — a missing permission must not break the turn.
    }
    const nth = this.steerCount > 1 ? ` ${this.steerCount}×` : "";
    const was = this.lastToolName ? ` · was **${this.lastToolName}**` : "";
    this.say(`-# ${STEER_EMOJI} **steered mid-run**${nth}${was}`);
  }

  /**
   * Interrupt the turn that is currently running, without killing the session.
   *
   * Uses the SDK's native `Query.interrupt()` (streaming-input mode only,
   * which is what we always use). The child process and its context survive —
   * the session simply returns control and waits for the next message.
   *
   * Our own pending queue is dropped here, on our side: the shipped CLI does
   * not implement `cancel_queued`, so anything we already handed over may
   * still run and is reported back via `stillQueued`.
   */
  async interrupt(): Promise<SdkInterruptResult> {
    const dropped = this.queue.length;
    const lastTool = this.lastToolName;
    this.queue = [];
    this.lastActivityAt = Date.now();
    cancelQuestionsFor(this.channelId);

    const stream = this.stream;
    if (this.closed || !stream) {
      this.endTurn();
      return { ok: false, dropped, stillQueued: [], lastTool };
    }

    try {
      const receipt = await stream.interrupt();
      const stillQueued =
        this.capabilities.includes("interrupt_receipt_v1") &&
        Array.isArray(receipt?.still_queued)
          ? receipt.still_queued
          : [];
      this.endTurn();
      return { ok: true, dropped, stillQueued, lastTool };
    } catch (err) {
      console.error(
        `[sdk] interrupt failed for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
      return { ok: false, dropped, stillQueued: [], lastTool };
    }
  }

  /** Turn is over: flush output, stop typing, reset per-turn markers. */
  /** Mark a turn as running: typing indicator on, watchdog armed. */
  private beginTurn(): void {
    this.turnActive = true;
    this.startTyping();
    this.armTurnWatchdog();
  }

  /**
   * Arm (or re-arm) the turn watchdog. Idempotent: a second message inside the
   * same turn extends the deadline, which is what a user steering a long task
   * expects.
   */
  private armTurnWatchdog(): void {
    this.clearTurnWatchdog();
    if (!(SDK_TURN_TIMEOUT_MS > 0)) return;
    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      if (this.closed || !this.turnActive) return;
      const minutes = Math.round(SDK_TURN_TIMEOUT_MS / 60_000);
      console.warn(
        `[sdk] turn in ${this.channelId} exceeded ${minutes}m — interrupting`,
      );
      this.say(
        `-# ⏱️ turn ran past ${minutes}m — interrupting it. The session keeps its context, so say "continue" to resume.`,
      );
      void this.interrupt();
    }, SDK_TURN_TIMEOUT_MS);
    // Never hold the process open for a watchdog.
    this.turnTimer.unref?.();
  }

  private clearTurnWatchdog(): void {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
  }

  private endTurn(): void {
    // Before the flags reset: an interrupted or errored turn still said things,
    // and logTurn() clears its own buffer, so this is safe to call on every path.
    const reply = this.turnText.join("\n\n");
    this.logTurn();
    this.clearTurnWatchdog();
    this.turnActive = false;
    this.turnModels = [];
    this.sawTurnOutput = false;
    this.steerCount = 0;
    this.closeActivity();
    this.turnProgressMode = null;
    this.closeTurnBoard();
    this.stopTyping();
    // The debounce must never outlive the turn, or the tail of a transcript
    // sits in the buffer until the next message arrives.
    void this.outbound.flush();
    // Names a new thread after its first reply; a no-op on every later turn.
    void maybeTitleThread(this.target, reply);
  }

  /**
   * Stop the session and kill its child process. `notice` is relayed to the
   * channel first, so a teardown the user did not ask for (an idle reap) can
   * explain itself.
   */
  async stop(reason = "stopped", notice?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    cancelQuestionsFor(this.channelId); // now: by the time the child is gone, a new session may be asking
    this.stopTyping();
    this.clearTurnWatchdog();
    this.pendingModelReacts = [];

    this.closeActivity();
    if (notice) this.say(notice);

    const wake = this.wake;
    this.wake = null;
    wake?.();

    try {
      this.abortController.abort();
    } catch {
      // already aborted
    }

    console.log(`[sdk] session for channel ${this.channelId} ${reason}`);
    if (this.loop) {
      await this.loop.catch(() => {});
    }
    // Before the relay closes, so the browser board's final edit still lands.
    await closeBrowserFor(this.channelId, `session ${reason}`).catch(() => false);
    await this.outbound.close();
  }

  // -------------------------------------------------------------------------
  // Streaming input generator
  // -------------------------------------------------------------------------

  private async *prompt(): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.pendingReplay.push(next);
        if (this.pendingReplay.length > REPLAY_LIMIT) this.pendingReplay.shift();
        yield next;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Main loop
  // -------------------------------------------------------------------------

  /**
   * Model for the child process.
   *
   * The child used to take whatever `ANTHROPIC_MODEL` the bot happened to have,
   * so `/model` (and a cron job's per-job model) applied to every runtime
   * except this one. `SDK_ANTHROPIC_MODEL` is the operator's default pin: it
   * applies only when there is no `/model` selection and no explicit override
   * (a cron job's model), both of which outrank it.
   */
  private modelEmoji(): string {
    return this.local && this.activeModel ? this.local.emoji : modelFamilyEmoji(this.activeModel);
  }

  /** `/local` choice, thread row first, then the parent channel. Default: the cloud. */
  private modelServer(): ModelServer | undefined {
    const name = resolveServerName(
      getChannelConfig(this.channelId)?.settings,
      this.parentId ? getChannelConfig(this.parentId)?.settings : undefined,
    );
    return name ? getModelServer(name) : undefined;
  }

  /**
   * Short system prompt for local sessions. The claude_code preset, the skill
   * listing and the bridged tool schemas together exceed a 32K
   * window, so a local child gets identity + channel prompt + the essentials.
   */
  private buildLocalSystemPrompt(): string {
    return [
      "You are a Discord agent (Threads Harness), a helpful assistant running on " +
        `${this.local?.name === LOCAL_SERVER ? "a local model" : `the model \`${this.local?.model}\``} and`,
      `wired to Discord channel ${this.channelId}. Your text output is relayed to the`,
      "channel: answer conversationally and concisely, using Discord markdown.",
      "",
      "You have shell and file tools (Bash, Read, Write, Edit, Grep, Glob) plus",
      "mcp__discordclaw__send_message, mcp__discordclaw__send_file and",
      "mcp__discordclaw__memory_search. Use a tool only when it is needed.",
      `Your working directory is ${this.sessionDir()}; write files there.`,
      "Do not edit the bot's source code.",
    ].join("\n") + this.buildIdentityPrompt() + this.buildChannelPrompt() + this.buildForkPrompt();
  }

  private modelEnvOverrides(): Record<string, string> {
    if (pickSdkEnv(process.env, "ANTHROPIC_MODEL") && !this.modelOverride && !getSelectedModel()) return {};
    const model = resolveModel(this.modelOverride);
    return model ? { ANTHROPIC_MODEL: model } : {};
  }

  /**
   * SOUL.md and the memory-recall rules — the bot's identity and habits.
   * Without them a channel answered as a
   * generic Claude Code session and never searched memory unasked.
   */
  private buildIdentityPrompt(): string {
    const parts: string[] = [];
    const soul = getSoul();
    if (soul) parts.push(`## Soul\n\n${soul}`);
    parts.push(MEMORY_RECALL_INSTRUCTIONS);
    return `\n\n${parts.join("\n\n")}`;
  }

  /**
   * Channel settings for this session, thread row first and then the parent.
   *
   * A session is keyed to a thread, but `/config set-prompt` is usually typed in
   * the parent channel — and that is also the row the main
   * agent reads. Checking the thread first keeps a per-thread override working
   * while making the channel-level setting actually land.
   */
  private channelSettings<T>(read: (config: ChannelConfig | undefined) => T): T {
    const own = read(getChannelConfig(this.channelId));
    if (own !== undefined && own !== null && own !== "") return own;
    if (!this.parentId) return own;
    return read(getChannelConfig(this.parentId));
  }

  /**
   * The channel's own system prompt from `/config set-prompt`, injected into
   * every session.
   */
  private buildChannelPrompt(): string {
    const prompt = this.channelSettings((config) => config?.systemPrompt);
    if (!prompt || !prompt.trim()) return "";
    return `\n\n## Channel Instructions\n\n${prompt.trim()}`;
  }

  /** Tells a thread opened by `/fork` that it is the copy. */
  private buildForkPrompt(): string {
    return buildForkPrompt(getChannelConfig(this.channelId)?.settings);
  }

  /**
   * The skill library: the skill metadata listing, with full content loaded
   * on demand through the bridged read_skill / list_skill_files tools. The SDK
   * prefixes MCP tool names, so the prompt points at the prefixed forms.
   */
  private buildSkillsPrompt(): string {
    const section = getSkillService()?.buildSkillsPromptSection();
    if (!section) return "";
    return [
      "",
      "",
      section,
      "",
      "Here these skill tools are named `mcp__discordclaw__read_skill`",
      "and `mcp__discordclaw__list_skill_files`. Skill instructions may refer to",
      "the host bot's tool names (e.g. `bash`, `write_file`, `send_message`) —",
      "use the closest equivalent available to you: the native Bash/Read/Write",
      "tools for local work, and the mcp__discordclaw__ tools for Discord.",
    ].join("\n");
  }

  /**
   * Model the SDK should fail over to when the primary is overloaded or
   * unavailable. The SDK retries the primary at the start of each user turn,
   * so an outage does not permanently demote the session.
   */
  private fallbackModelOption(): string | undefined {
    const primary =
      pickSdkEnv(process.env, "ANTHROPIC_MODEL") || resolveModel(this.modelOverride);
    return resolveFallbackModel(
      primary,
      pickSdkEnv(process.env, "FALLBACK_MODEL"),
      undefined,
      process.env.ANTHROPIC_MODEL,
    );
  }

  /** The operator's own MCP servers, from `mcpServers` in data/config.json. */
  private configuredMcpServers(): NonNullable<Options["mcpServers"]> {
    const { servers, skipped } = resolveMcpServers(getAppConfig().mcpServers, process.env);
    for (const { server, variable } of skipped) {
      log.warn(`MCP server "${server}" skipped: ${variable} is not set`);
    }
    return connectMcpServers(servers);
  }

  private buildOptions(): Options {
    const resume = loadSdkSessionId(this.channelId);
    // A resumed child's cumulative cost includes the transcript it resumes.
    this.lastCostUsd = resume ? loadSdkCostBaseline(this.channelId) : 0;
    this.local = this.modelServer();
    const local = this.local;
    this.lean = local?.lean ?? false;
    const lean = this.lean;
    // No cloud fallback for a local child: its base URL is the local server.
    const fallbackModel = local ? undefined : this.fallbackModelOption();
    // Both are Anthropic features; a local server knows neither.
    this.tuning = local ? {} : sessionTuning(this.channelId, this.parentId);
    const options: Options = {
      ...(fallbackModel ? { fallbackModel } : {}),
      cwd: this.sessionDir(),
      env: buildSdkEnv({ overrides: this.modelEnvOverrides() }),
      // Unguarded by operator choice: no permission prompts, no canUseTool.
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      abortController: this.abortController,
      includePartialMessages: false,
      // 'project' loads the workspace CLAUDE.md and .claude/settings.json — the
      // workspace conventions are written there, and without this the SDK never
      // reads them. 'user' is still omitted, so the operator's own ~/.claude
      // settings stay un-inherited.
      settingSources: ["project"],
      // Session folders sit inside the bot's checkout, so the CLI would also walk
      // up to these. They are notes for people changing the bot, and at ~80 KB
      // they cost every conversation far more than they tell it.
      settings: {
        claudeMdExcludes: REPO_AGENT_DOCS,
        ...(this.tuning.cache ? { promptCacheTtl: this.tuning.cache } : {}),
      },
      ...(this.tuning.effort ? { effort: this.tuning.effort } : {}),
      mcpServers: {
        discordclaw: createBridgeMcpServer({
          channelId: this.channelId,
          guildId: this.target.guildId,
          dmUserId: this.target.recipientId,
          // A getter, not a value: the server is built once but the person
          // talking changes, and ask_user must follow them.
          getUserId: this.currentUserId,
          sessionDir: this.sessionDir(),
          openEditable: (payload) => this.outbound.pushEditable(payload),
          submitChat: (text, userId, userName) => this.submit({ text, userId, userName }),
          ...(lean ? { onlyTools: LOCAL_BRIDGE_TOOLS } : {}),
        }),
        ...(lean ? {} : this.configuredMcpServers()),
      },
      systemPrompt: lean ? this.buildLocalSystemPrompt() : {
        type: "preset",
        preset: "claude_code",
        append: [
          "You are a Discord agent (Threads Harness), running as a Claude Agent SDK session",
          `wired directly to Discord channel ${this.channelId}. Your normal text output`,
          "is relayed to that channel, so answer conversationally and concisely, with",
          "Discord markdown. Keep replies short unless asked for depth.",
          "",
          `Your working directory is this session's own folder:`,
          `  ${this.sessionDir()}`,
          "Everything you produce belongs in there — notes, reports, generated files,",
          "checkouts, scratch files. Relative paths already land in it, so",
          "`findings.md` is correct as written; you only need a full path to reach",
          "outside. Uploads arrive in `inbox/<message-id>/` inside the same folder.",
          "Its CLAUDE.md is the durable record of this conversation: keep Status",
          "current and log decisions as you go.",
          "",
          `Above you sit the shared workspace root (${SDK_WORKSPACE_DIR}, with every`,
          `other session's folder under ${SDK_SESSIONS_DIR}) and the bot's own source`,
          `checkout (${PROJECT_ROOT}; read its CLAUDE.md before you work on it). Tool`,
          "calls are not gated, so treat anything outside your own folder with care,",
          "and don't write into another session's.",
          "",
          "That checkout is the bot that is running right now: never edit it in place.",
          "To change the bot, make a git worktree or a clone inside your own folder, work",
          "on a branch there, and open a pull request for the user to review.",
          "Use the mcp__discordclaw__ tools for Discord actions (send_message,",
          "send_file, ask_user) and memory.",
          "",
          "New user messages can arrive while you are still working. Treat them as",
          "additional instructions from the same person and adapt mid-task.",
        ].join("\n") +
          this.buildIdentityPrompt() +
          this.buildChannelPrompt() +
          this.buildForkPrompt() +
          this.buildSkillsPrompt() +
          (local ? modelServerNote(local) : ""),
      },
      ...(resume ? { resume } : {}),
      stderr: (data: string) => {
        const trimmed = data.trim();
        if (trimmed) console.error(`[sdk:cli] ${trimmed.slice(0, 500)}`);
      },
    };
    return local ? this.applyLocalOptions(options, local) : options;
  }

  /**
   * Local-model lean mode on top of the normal options: the local server's env
   * (cloud credentials replaced), the small built-in tool set, and no project
   * settings — the repo CLAUDE.md alone would fill a 32K window.
   */
  private applyLocalOptions(options: Options, server: ModelServer): Options {
    return {
      ...options,
      env: buildSdkEnv({ overrides: buildLocalModelEnv(server) }),
      // Full mode (enough context) keeps the normal tools and project
      // settings.
      ...(this.lean ? { tools: [...LOCAL_BUILTIN_TOOLS], settingSources: [] } : {}),
    };
  }

  /**
   * Run the SDK session until it ends.
   *
   * A stored session id can go stale (the CLI prunes its own transcripts, or a
   * restart lands on a different machine). Resuming it then fails immediately —
   * before the `system/init` handshake — and every later turn in that thread
   * hits the same wall. So a failure with no handshake is treated as a bad
   * resume exactly once: forget the id, replay whatever the CLI never answered,
   * and start fresh.
   */
  private async run(): Promise<void> {
    ensureSdkDirs();
    ensureSdkSessionDir(this.channelId, this.parentId, this.logChannelName);

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        let options: Options;
        try {
          options = this.buildOptions();
        } catch (err) {
          // Such as a model server that is no longer in the config.
          this.say(`⚠️ Couldn't start: ${err instanceof Error ? err.message : String(err)}`);
          this.endTurn();
          return;
        }
        const resumed = Boolean(options.resume);
        this.sawInit = false;
        this.activeModel = null;
        if (options.resume) this.ensureTranscriptVisible(options.resume);

        // A retry inherits a queue that the previous attempt's endTurn() just
        // marked idle, so re-arm the turn state before handing it over.
        if (this.queue.length > 0) {
          this.beginTurn();
        }

        console.log(
          `[sdk] starting SDK session for channel ${this.channelId} (cwd=${options.cwd}${options.resume ? `, resume=${options.resume}` : ""})`,
        );

        try {
          const stream = query({ prompt: this.prompt(), options });
          this.stream = stream;
          for await (const message of stream) {
            this.lastActivityAt = Date.now();
            await this.relay(message);
          }
          return;
        } catch (err) {
          if (this.closed) return;
          const detail = err instanceof Error ? err.message : String(err);
          log.error("SDK session error", err, {
            channelId: this.channelId,
            sdkSessionId: this.sdkSessionId,
            resumed,
            attempt,
          });

          if (resumed && !this.sawInit && attempt === 0) {
            console.log(
              `[sdk] resume failed for ${this.channelId} — clearing stored session id and starting fresh`,
            );
            clearSdkSessionId(this.channelId);
            this.sdkSessionId = undefined;
            // Drop the abandoned generator's waker so a message arriving during
            // the retry can't be yielded into the dead stream.
            this.wake = null;
            this.requeueForReplay();
            this.say(
              "-# ⚠️ couldn't resume the previous SDK session — starting a fresh one (earlier context is gone)",
            );
            continue;
          }

          this.say(`⚠️ SDK session error: ${detail.slice(0, 500)}`);
          return;
        } finally {
          this.stream = null;
          if (!this.closed) cancelQuestionsFor(this.channelId); // crashed: nobody is waiting for an answer
          this.endTurn();
        }
      }
    } finally {
      removeSession(this.channelId, this);
    }
  }

  /**
   * Cross-check where the CLI actually put this session's transcript.
   *
   * `claudeProjectKey()` encodes a rule that is not a documented contract, so a
   * CLI change could silently break the transcript relocation above — and the
   * symptom would be a session quietly losing its history, which is exactly the
   * failure that is hardest to notice. The handshake tells us the real path, so
   * compare and complain loudly.
   */
  private checkTranscriptLocation(message: { transcript_path?: unknown }): void {
    const actual = message.transcript_path;
    if (typeof actual !== "string" || actual.length === 0) return;
    const expected = claudeProjectDir(this.sessionDir());
    if (path.resolve(path.dirname(actual)) === path.resolve(expected)) return;
    console.error(
      `[sdk] transcript path mismatch for ${this.channelId}: CLI wrote ${actual}, expected it under ${expected} — session-dirs.ts#claudeProjectKey may be stale`,
    );
  }

  /**
   * Put messages the CLI never answered back at the front of the queue, so a
   * fresh session after a failed resume still does the work that was asked for.
   * The stored session_id is dropped — the new session assigns its own.
   */
  private requeueForReplay(): void {
    if (this.pendingReplay.length === 0) return;
    const replay = this.pendingReplay.map(
      (message) => ({ ...message, session_id: "" }) as SDKUserMessage,
    );
    this.pendingReplay = [];
    this.queue = [...replay, ...this.queue];
  }

  // -------------------------------------------------------------------------
  // Relay SDK messages to Discord
  // -------------------------------------------------------------------------

  private async relay(message: SDKMessage): Promise<void> {
    if (message.type === "system") {
      const subtype = (message as { subtype?: string }).subtype;
      const sessionId = (message as { session_id?: string }).session_id;
      if (subtype === "init") {
        this.sawInit = true;
        this.reportModel((message as { model?: unknown }).model);
        // Feature-detect from the init handshake rather than sniffing versions.
        const caps = (message as { capabilities?: unknown }).capabilities;
        this.capabilities = Array.isArray(caps)
          ? caps.filter((c): c is string => typeof c === "string")
          : [];
        // Once stopped, never: /clear has just dropped the id.
        if (sessionId && !this.closed) {
          this.sdkSessionId = sessionId;
          saveSdkSessionId(this.channelId, this.parentId, sessionId);
          console.log(`[sdk] session id ${sessionId} for ${this.channelId}`);
        }
        this.checkTranscriptLocation(message as { transcript_path?: unknown });
      }
      const event = taskEventFromSdk(message);
      if (event) this.onTaskEvent(event);
      return;
    }

    if (message.type === "assistant") {
      const blocks = (message as { message?: { content?: unknown } }).message
        ?.content;
      if (!Array.isArray(blocks)) return;
      const parentToolUseId = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
      const replyModel = (message as { message?: { model?: unknown } }).message?.model;
      if (parentToolUseId == null && typeof replyModel === "string" && replyModel) {
        this.turnModels.push(replyModel);
      }

      for (const block of blocks) {
        const b = block as Record<string, unknown>;
        // A subagent blocked on ask_user is the one reliable "needs you" signal.
        if (
          b.type === "tool_use" &&
          typeof parentToolUseId === "string" &&
          typeof b.id === "string" &&
          typeof b.name === "string" &&
          /(^|__)ask_user$/.test(b.name)
        ) {
          this.onTaskEvent({ kind: "ask_started", parentToolUseId, askToolUseId: b.id });
        }
        if (b.type === "text" && typeof b.text === "string") {
          const text = b.text.trim();
          if (text) {
            this.sawTurnOutput = true;
            this.turnText.push(text);
            // Close the status line first, so it reads as "what led up to this".
            this.closeActivity();
            this.say(text);
          }
        } else if (b.type === "tool_use") {
          this.sawTurnOutput = true;
          this.lastToolName =
            typeof b.name === "string"
              ? b.name.replace(/^mcp__discordclaw__/, "")
              : "tool";
          if (typeof b.id === "string") this.rememberToolName(b.id, this.lastToolName);
          this.relayToolUse(b);
        }
      }
      return;
    }

    // A tool that fails mid-turn is otherwise invisible: the model sees the
    // error and may quietly work around it, leaving the channel with a gap.
    if (message.type === "user") {
      const blocks = (message as { message?: { content?: unknown } }).message
        ?.content;
      if (!Array.isArray(blocks)) return;
      for (const block of blocks) {
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
          this.onTaskEvent({ kind: "ask_answered", askToolUseId: b.tool_use_id });
        }
        if (b.type !== "tool_result" || b.is_error !== true) continue;
        const name =
          (typeof b.tool_use_id === "string" && this.toolNames.get(b.tool_use_id)) ||
          "tool";
        const detail = summariseToolResult(b.content);
        this.sawTurnOutput = true;
        const mode = this.progressMode();
        if (mode === "off") continue;
        if (mode === "concise" && this.activity) {
          // Folded into the tally rather than a line of its own.
          this.activity.tracker.fail();
          this.activity.handle.update(statusPayload(this.activity.tracker.renderLive()));
          continue;
        }
        this.sayProgress(
          detail
            ? `-# ⚠️ **${name}** failed · ${detail}`
            : `-# ⚠️ **${name}** failed`,
        );
      }
      return;
    }

    if (message.type === "result") {
      const subagents = this.subagentReport();
      this.endTurn();
      // The CLI answered, so nothing is left to replay — unless it never
      // started: a dead resume also ends in a `result`, before any init.
      if (this.sawInit) this.pendingReplay = [];
      const result = message as {
        subtype?: string;
        is_error?: boolean;
        result?: string;
      };
      if (result.is_error) {
        const detail =
          typeof result.result === "string" && result.result
            ? result.result
            : (result.subtype ?? "unknown error");
        this.say(`⚠️ Turn ended with an error: ${detail.slice(0, 500)}`);
      }
      const usageLine = this.formatUsage(message as Record<string, unknown>);
      const footer = foldSubagentReport(usageLine, subagents);
      if (footer) this.say(footer);
      void this.outbound.flush();
      return;
    }
  }

  // -------------------------------------------------------------------------
  // Subagent board
  // -------------------------------------------------------------------------

  /** Fold a task event into the session's map and refresh the boards showing it. */
  private onTaskEvent(event: TaskEvent): void {
    try {
      const before = this.tasks;
      this.tasks = applyTaskEvent(this.tasks, event);
      if (this.tasks === before) return;
      if (event.kind === "started") {
        if (!this.board) this.openTurnBoard(event.taskId);
        else this.board.taskIds.add(event.taskId);
        this.turnTaskIds.add(event.taskId);
      }
      for (const board of this.boards()) this.refreshBoard(board);
      this.retireFinishedBoards();
    } catch (err) {
      console.error(
        `[sdk] subagent board update failed for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /** One board per turn; it also carries subagents still running from before. */
  private openTurnBoard(firstTaskId: string): void {
    const taskIds = new Set([...liveTaskIds(this.tasks), firstTaskId]);
    const view = boardView(this.tasks, taskIds);
    this.board = { handle: this.outbound.pushEditable(renderBoard(view)), taskIds };
  }

  private refreshBoard(board: SubagentBoardMessage): void {
    board.handle.update(renderBoard(boardView(this.tasks, board.taskIds)));
  }

  private boards(): SubagentBoardMessage[] {
    return this.board ? [this.board, ...this.pastBoards] : [...this.pastBoards];
  }

  /** Stop editing past boards once nothing on them can change. */
  private retireFinishedBoards(): void {
    const live = new Set(liveTaskIds(this.tasks));
    this.pastBoards = this.pastBoards.filter((board) => {
      if ([...board.taskIds].some((id) => live.has(id))) return true;
      void board.handle.finalize();
      return false;
    });
  }

  /** End of turn: the board stays editable only while it shows live tasks. */
  private closeTurnBoard(): void {
    this.turnTaskIds.clear();
    if (!this.board) return;
    this.pastBoards.unshift(this.board);
    this.board = null;
    for (const old of this.pastBoards.splice(MAX_LIVE_BOARDS)) void old.handle.finalize();
    this.retireFinishedBoards();
  }

  private subagentReport(): string | null {
    if (this.turnTaskIds.size === 0) return null;
    return renderCompletionReport(boardView(this.tasks, this.turnTaskIds));
  }

  /** A subagent this session has seen, for the detail panel. */
  subagent(taskId: string): SubagentTask | undefined {
    return findTask(this.tasks, taskId);
  }

  /** Stop one running subagent via the SDK's native `Query.stopTask()`. */
  async stopSubagent(taskId: string): Promise<SdkSubagentStopResult> {
    const task = findTask(this.tasks, taskId);
    const stream = this.stream;
    if (!task || (task.status !== "running" && task.status !== "needs_you")) return "not_running";
    if (this.closed || !stream) return "not_running";
    try {
      await stream.stopTask(taskId);
      return "stopped";
    } catch (err) {
      console.error(
        `[sdk] stopTask(${taskId}) failed for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
      return "failed";
    }
  }

  /** Inject a steer aimed at one subagent through the normal submit path. */
  steerSubagent(taskId: string, text: string, userId: string, userName: string): boolean {
    const task = findTask(this.tasks, taskId);
    if (this.closed || !task || !text.trim()) return false;
    this.submit({ text: steerMessageText(task, text), userId, userName });
    return true;
  }

  /**
   * Persist this turn's assistant text as one conversation row, so session output
   * is visible to /history, the archive and `get_conversation_history` like any
   * other channel. Best-effort: logging must never break a turn.
   *
   * What is stored is what the channel saw — relayed text, not tool detail.
   */
  private logTurn(): void {
    const text = this.turnText.join("\n\n").trim();
    this.turnText = [];
    if (!this.logSessionId || !text) return;

    try {
      addMessage({
        sessionId: this.logSessionId,
        role: "assistant",
        content: text,
      });
      broadcastLog({
        type: "message",
        sessionId: this.logSessionId,
        role: "assistant",
        content: text,
        channel: this.logChannelName ?? this.channelId,
        timestamp: Date.now(),
      });
    } catch (err) {
      console.error(
        `[sdk] failed to log turn for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /** Remember a tool_use id so its result can be labelled. Bounded. */
  private rememberToolName(id: string, name: string): void {
    this.toolNames.set(id, name);
    if (this.toolNames.size > TOOL_NAME_CACHE_LIMIT) {
      const oldest = this.toolNames.keys().next().value;
      if (oldest !== undefined) this.toolNames.delete(oldest);
    }
  }

  /**
   * Per-turn usage footer, matching the main path's `-# 📊` line.
   *
   * `usage` is per-turn for the main loop, but `total_cost_usd` is cumulative
   * across a streaming-input session, so the cost shown is the delta since the
   * previous result.
   */
  private formatUsage(result: Record<string, unknown>): string | null {
    const usage = result.usage as Record<string, unknown> | undefined;
    if (!usage) return null;

    const inTokens = num(usage.input_tokens);
    const outTokens = num(usage.output_tokens);
    const cacheRead = num(usage.cache_read_input_tokens);
    const cacheCreate = num(usage.cache_creation_input_tokens);
    if (inTokens + outTokens + cacheRead + cacheCreate === 0) return null;

    const totalCost = num(result.total_cost_usd);
    const turnCost = computeTurnCost(totalCost, this.lastCostUsd);
    if (totalCost > 0) {
      this.lastCostUsd = totalCost;
      try {
        saveSdkCostBaseline(this.channelId, totalCost);
      } catch (err) {
        console.warn(`[sdk] could not persist cost baseline for ${this.channelId}:`, err);
      }
    }

    const decided = decideTurnModel({
      activeModel: this.activeModel,
      turnModels: this.turnModels,
      usageModel: primaryModel(result.modelUsage),
    });
    const model = decided.model;
    const durationMs = num(result.duration_ms);
    const cached = cacheRead > 0 ? ` (${fmtTokens(cacheRead)} cached)` : "";
    const durationPart = durationMs > 0 ? ` · ${fmtDuration(durationMs)}` : "";

    const failedOver = decided.failoverFrom
      ? ` (failover from ${shortModelName(decided.failoverFrom)})`
      : "";
    if (failedOver) console.log(`[sdk] ${this.channelId} turn ran on ${model}, started on ${decided.failoverFrom}`);
    const footer = `-# 📊 ${model}${failedOver} · ${fmtTokens(inTokens + cacheRead + cacheCreate)} in${cached} / ${fmtTokens(outTokens)} out · ${this.local ? serverCost(this.local.name) : `$${turnCost.toFixed(4)}`}${durationPart}`;
    if (!this.local && SDK_TURN_MAX_COST_USD > 0 && turnCost > SDK_TURN_MAX_COST_USD) {
      return `${footer}\n-# 💸 that turn cost $${turnCost.toFixed(4)}, over the $${SDK_TURN_MAX_COST_USD.toFixed(2)} soft cap`;
    }
    return footer;
  }

  private formatToolUse(block: Record<string, unknown>): string {
    const name = typeof block.name === "string" ? block.name : "tool";
    const input = block.input as Record<string, unknown> | undefined;
    let preview = "";
    if (input) {
      const candidate =
        (typeof input.command === "string" && input.command) ||
        (typeof input.file_path === "string" && input.file_path) ||
        (typeof input.path === "string" && input.path) ||
        (typeof input.pattern === "string" && input.pattern) ||
        (typeof input.query === "string" && input.query) ||
        (typeof input.url === "string" && input.url) ||
        "";
      preview = candidate
        ? String(candidate).replace(/\s+/g, " ").slice(0, TOOL_PREVIEW_CHARS)
        : "";
    }
    const shortName = name.replace(/^mcp__discordclaw__/, "");
    return preview
      ? `-# ⚙️ **${shortName}** \`${preview}\``
      : `-# ⚙️ **${shortName}**`;
  }

  /**
   * The channel's `/progress` mode (thread first, then parent), read once per
   * turn — unlike the prompt settings it needs no new session to apply.
   */
  private progressMode(): ProgressMode {
    if (this.turnProgressMode) return this.turnProgressMode;
    let mode: ProgressMode | undefined;
    try {
      mode = this.channelSettings((config) => getProgressMode(config));
    } catch {
      // No DB (tests) or a bad row: fall back to the default.
    }
    this.turnProgressMode = mode ?? DEFAULT_PROGRESS_MODE;
    return this.turnProgressMode;
  }

  /** Relay one tool call according to the channel's progress mode. */
  private relayToolUse(block: Record<string, unknown>): void {
    const mode = this.progressMode();
    if (mode === "off") return;
    if (mode === "verbose") {
      this.sayProgress(this.formatToolUse(block));
      return;
    }
    if (!this.activity) {
      const tracker = new ActivityTracker();
      tracker.record(block.name, block.input);
      this.activity = {
        tracker,
        handle: this.outbound.pushEditable(statusPayload(tracker.renderLive())),
      };
      return;
    }
    this.activity.tracker.record(block.name, block.input);
    this.activity.handle.update(statusPayload(this.activity.tracker.renderLive()));
  }

  /** Collapse the live status line into its one-line summary. */
  private closeActivity(): void {
    const activity = this.activity;
    if (!activity) return;
    this.activity = null;
    void activity.handle.finalize(statusPayload(activity.tracker.renderSummary()));
  }

  /** Relay a line to the channel promptly, behind the shared send queue. */
  private say(text: string): void {
    this.outbound.push(text);
  }

  /** Relay a tool-progress line — merged with its neighbours, then sent. */
  private sayProgress(text: string): void {
    this.outbound.pushCoalescing(text);
  }

  // -------------------------------------------------------------------------
  // Typing indicator
  // -------------------------------------------------------------------------

  private startTyping(): void {
    if (!this.target.sendTyping) return;
    this.target.sendTyping().catch(() => {});
    if (this.typingTimer) return;
    this.typingTimer = setInterval(() => {
      if (!this.turnActive) {
        this.stopTyping();
        return;
      }
      this.target.sendTyping?.().catch(() => {});
    }, 8_000);
  }

  private stopTyping(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const sessions = new Map<string, SdkSession>();

function removeSession(channelId: string, session: SdkSession): void {
  if (sessions.get(channelId) === session) {
    sessions.delete(channelId);
  }
}

/** Ensure the SDK data directories exist. */
export function ensureSdkDirs(): void {
  for (const dir of [SDK_DIR, SDK_WORKSPACE_DIR]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}


/** Get (or create) the SDK session for a channel and hand it a message. */
export function submitToSdkSession(
  target: SdkChannelTarget,
  message: SdkIncomingMessage,
): SdkSession {
  let session = sessions.get(target.id);
  if (!session || session.isClosed) {
    session = new SdkSession(target);
    sessions.set(target.id, session);
  } else {
    session.setTarget(target);
  }
  session.submit(message);
  return session;
}

/**
 * True when a live (non-closed) SDK session is keyed to this exact channel id.
 *
 * Routing keys a reply to the session that owns the channel it landed in, so a
 * reply to a cron report inside its own thread reaches the session that wrote
 * it rather than starting a second one with none of that context.
 */
export function hasLiveSdkSession(channelId: string): boolean {
  const session = sessions.get(channelId);
  return session !== undefined && !session.isClosed;
}

/** True when this exact channel's session is in the middle of a turn. */
export function isSdkSessionBusy(channelId: string): boolean {
  const session = sessions.get(channelId);
  return session !== undefined && !session.isClosed && session.isBusy;
}

/** Number of live SDK sessions. */
export function activeSdkSessionCount(): number {
  return sessions.size;
}

/** Channel ids with a live SDK session. */
export function activeSdkChannelIds(): string[] {
  return [...sessions.keys()];
}

/** One entry per live session, with the model its child reported (null before handshake). */
export interface SdkLiveSession {
  channelId: string;
  parentId: string | null;
  model: string | null;
}

/** Live sessions with the model each is actually running. */
export function activeSdkSessions(): SdkLiveSession[] {
  const out: SdkLiveSession[] = [];
  for (const [channelId, session] of sessions) {
    if (session.isClosed) continue;
    out.push({ channelId, parentId: session.parentId, model: session.model });
  }
  return out;
}

/**
 * Live session ids a channel owns: itself, plus every thread under it.
 *
 * Sessions are keyed to threads while `/clear` and `/interrupt` are usually
 * typed in the parent channel. Without this lookup those commands
 * reported "no active session here" while a turn was streaming one level down.
 */
export function sdkSessionChannelIdsUnder(channelId: string): string[] {
  const ids: string[] = [];
  for (const [id, session] of sessions) {
    if (session.isClosed) continue;
    if (id === channelId || session.parentId === channelId) ids.push(id);
  }
  return ids;
}

/**
 * Interrupt every live session a channel owns (see
 * `sdkSessionChannelIdsUnder`). Returns one entry per session interrupted.
 */
export async function interruptSdkSessionsUnder(
  channelId: string,
): Promise<Array<{ channelId: string; result: SdkInterruptResult }>> {
  const out: Array<{ channelId: string; result: SdkInterruptResult }> = [];
  for (const id of sdkSessionChannelIdsUnder(channelId)) {
    const result = await interruptSdkSession(id);
    if (result) out.push({ channelId: id, result });
  }
  return out;
}

/** Stop every live session a channel owns. Returns how many were stopped. */
export async function stopSdkSessionsUnder(channelId: string): Promise<number> {
  // All at once: each one takes a moment to end, and its open question ends with it.
  const stopped = await Promise.all(sdkSessionChannelIdsUnder(channelId).map((id) => stopSdkSession(id)));
  return stopped.filter(Boolean).length;
}

/**
 * Interrupt the current turn of one channel's SDK session, keeping the
 * session (and its context) alive. Returns null when no session is running.
 */
export async function interruptSdkSession(
  channelId: string,
): Promise<SdkInterruptResult | null> {
  const session = sessions.get(channelId);
  if (!session || session.isClosed) return null;
  return session.interrupt();
}

/**
 * The live session that knows a subagent: the channel's own session first,
 * then any thread session under it (a board lives in the thread, but be
 * forgiving about where the click came from).
 */
export function findSdkSubagent(
  channelId: string,
  taskId: string,
): { session: SdkSession; task: SubagentTask } | null {
  for (const id of [channelId, ...sdkSessionChannelIdsUnder(channelId)]) {
    const session = sessions.get(id);
    if (!session || session.isClosed) continue;
    const task = session.subagent(taskId);
    if (task) return { session, task };
  }
  return null;
}

/** Stop one subagent by task id. */
export async function stopSdkSubagent(
  channelId: string,
  taskId: string,
): Promise<SdkSubagentStopResult> {
  const found = findSdkSubagent(channelId, taskId);
  if (!found) return "not_running";
  return found.session.stopSubagent(taskId);
}

/** Steer one subagent by task id. False when no live session knows it. */
export function steerSdkSubagent(
  channelId: string,
  taskId: string,
  text: string,
  userId: string,
  userName: string,
): boolean {
  const found = findSdkSubagent(channelId, taskId);
  if (!found) return false;
  return found.session.steerSubagent(taskId, text, userId, userName);
}

export interface TuningResult {
  /** Switched while running. */
  updated: number;
  /** Idle ones that were closed; the next message resumes them with the new settings. */
  reopened: number;
  /** Busy ones that keep the old settings until they next close. */
  later: number;
}

/** Bring every live session in line with `/cache` and `/effort`. */
export async function applySdkTuning(): Promise<TuningResult> {
  const result: TuningResult = { updated: 0, reopened: 0, later: 0 };
  await Promise.all(
    [...sessions.values()].map(async (session) => {
      const outcome = await session.applyTuning();
      if (outcome === "reopen") {
        await stopSdkSession(session.channelId);
        result.reopened += 1;
      } else if (outcome) result[outcome] += 1;
    }),
  );
  return result;
}

/** Stop the SDK session for one channel. Returns true if one was running. */
export async function stopSdkSession(channelId: string): Promise<boolean> {
  const session = sessions.get(channelId);
  if (!session) return false;
  await session.stop("stopped by request");
  removeSession(channelId, session); // not one that a message started meanwhile
  return true;
}

/**
 * Forget everything we remember about a channel: stop the live session and drop
 * the stored SDK session id, so the next message starts a genuinely fresh
 * session instead of resuming. This is what `/clear` means — clearing our own
 * conversation rows does nothing, because an SDK session keeps its context
 * inside the CLI, not in our DB.
 *
 * Returns whether a live session was stopped.
 */
export async function resetSdkSession(channelId: string): Promise<boolean> {
  const stopping = stopSdkSession(channelId);
  // Before the wait: a message that arrives meanwhile starts a new session, and
  // must not find the old id.
  if (loadSdkSessionId(channelId)) clearSdkSessionId(channelId);
  return stopping;
}

/**
 * `/clear` semantics for a whole channel: reset the channel and its threads,
 * running or not. A thread whose session was reaped still has a stored resume
 * id, and its next message would bring the old conversation back. Returns how
 * many running sessions were stopped and how many idle ones were forgotten.
 */
export async function resetSdkSessionScope(
  channelId: string,
): Promise<{ stopped: number; idle: number }> {
  const ids = new Set([channelId, ...sdkSessionChannelIdsUnder(channelId), ...getThreadIds(channelId)]);
  const reset = await Promise.all(
    [...ids].map(async (id) => {
      const wasStored = loadSdkSessionId(id) !== undefined;
      return { wasStored, wasRunning: await resetSdkSession(id) };
    }),
  );
  return {
    stopped: reset.filter((r) => r.wasRunning).length,
    idle: reset.filter((r) => r.wasStored && !r.wasRunning).length,
  };
}

/** Stop every SDK session. Returns how many were stopped. */
export async function stopAllSdkSessions(): Promise<number> {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all(all.map((s) => s.stop("stopped (shutdown/stop-all)")));
  return all.length;
}

// ---------------------------------------------------------------------------
// Idle reaping
// ---------------------------------------------------------------------------

let idleTimer: ReturnType<typeof setInterval> | null = null;

function startIdleReaper(): void {
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    for (const [channelId, session] of [...sessions.entries()]) {
      if (session.idleMs > SDK_IDLE_MS) {
        const idleMinutes = Math.round(session.idleMs / 60_000);
        sessions.delete(channelId);
        void session.stop(
          `reaped after ${Math.round(session.idleMs / 1000)}s idle`,
          // Mention-only servers get no unprompted messages, this one included.
          isMentionOnlyGuild(session.guildId)
            ? undefined
            : `-# 💤 SDK session closed after ${idleMinutes}m idle — the next message resumes it`,
        );
      }
    }
  }, IDLE_SWEEP_INTERVAL_MS);
  idleTimer.unref?.();
}

// ---------------------------------------------------------------------------
// Orphan sweep
//
// If we were SIGKILLed, SDK child processes can outlive us. We identify them by
// looking for claude processes whose cwd is the SDK workspace directory *or
// anything beneath it* (sessions each run in their own folder under
// `sessions/`, so an exact match would miss every one of them), and — the part
// that matters — that have no live bot instance among their ancestors. A claude
// under a *running* bot is not an orphan: sweeping it is how a second instance
// booting next to a live one killed the live one's sessions
// (`exited with code 143`). The decision lives in orphan-sweep.ts so it can be
// tested without /proc; this function only applies it.
// ---------------------------------------------------------------------------

/**
 * Kill leftover SDK child processes from a previous run. Processes that belong
 * to another live bot instance are left alone.
 */
export function sweepOrphanSdkProcesses(): number {
  if (process.platform !== "linux" || !existsSync("/proc")) return 0;

  const plan = findOrphans(linuxProcSource, {
    workspaceDir: SDK_WORKSPACE_DIR,
    selfPid: process.pid,
  });

  if (plan.kept.length > 0) {
    // Not an error, but never silent: it means two bot instances are running.
    const owners = [...new Set(plan.kept.map((k) => k.ownerPid))].join(", ");
    console.warn(
      `[sdk] boot sweep left ${plan.kept.length} SDK process(es) alone — they belong to a live bot instance (pid ${owners}); another instance is already running`,
    );
  }

  let killed = 0;
  for (const target of plan.sweep) {
    try {
      process.kill(target.pid, "SIGTERM");
      killed += 1;
      console.log(`[sdk] swept orphan SDK process ${target.pid}: ${target.cmdline.slice(0, 120)}`);
    } catch {
      // already gone
    }
  }

  return killed;
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

let shutdownHooksInstalled = false;

/**
 * Initialise the SDK runtime: create directories,
 * sweep orphaned children from a previous run, start the idle reaper and
 * install shutdown hooks.
 * Safe to call more than once.
 */
export function initSdk(): void {
  ensureSdkDirs();
  sweepOrphanSdkProcesses();
  startIdleReaper();

  if (shutdownHooksInstalled) return;
  shutdownHooksInstalled = true;

  const shutdown = () => {
    void stopAllSdkSessions();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("beforeExit", shutdown);
}
