// ---------------------------------------------------------------------------
// One conversation in Discord: a channel, a thread or a DM
//
// Every one of them is served by a long-lived session, and so is every cron
// agent turn. Messages go to the agent as a stream that stays open, which is what
// lets a new one be injected while a turn is already running. The agent itself
// comes from src/providers.
//
// Boundaries: effectively none, by operator choice. Nothing confines an agent to
// its folder, it inherits the whole process environment, secrets included, and
// its tool calls are not gated. To restore guard rails, start with the provider's
// environment and permission settings.
// ---------------------------------------------------------------------------

import { answersIn, mayUse, refusalNote, roleOf, type Role } from "../shared/access.js";
import { profileAt } from "../shared/config.js";
import { isQuiet, type Profile } from "../shared/profiles.js";
import { asSaidWithProfile } from "./speaker.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { hasLittleRoom, type CompactAt } from "../providers/compact-at.js";
import { plainModelId, PROVIDERS } from "../providers/registry.js";
import {
  ConversationGoneError,
  type AgentEvent,
  type AgentMessage,
  type AgentProvider,
  type AgentSession,
  type TurnUsage,
} from "../providers/types.js";
import { DATA_DIR } from "../shared/paths.js";
import { threadEvents, type HowItEnded, type StartedBy, type ThreadPlace } from "../shared/thread-events.js";
import { getChannelConfig, getThreadIds, addMessage, type TokenUsage } from "../db/index.js";
import { forgetWaiting, markNotStarted, markStarted } from "../db/waiting.js";
import { goingDown, isRestarting } from "../restart.js";
import { keysForAgents, keysVersion } from "../keys/box.js";
import { providerLabel } from "../shared/model-label.js";
import { askAboutUnlisted } from "../shared/server-list-refresh.js";
import { modelFamilyEmoji, shortModelName, smallModelFor } from "../shared/model-router.js";
import { createTitler, maybeTitleThread } from "../shared/thread-title.js";
import { decideTurnModel } from "./turn-model.js";
import { sendChunked } from "../shared/discord-utils.js";
import { fmtDuration, fmtSize, fmtTokens } from "../shared/format.js";
import { pickSdkEnv, turnTimeoutMs } from "./env.js";
import { needKnownProfiles, seatDir, setUpAgent, wantedTuning, type Seat } from "./agent-setup.js";
import { bringMemoryAlong } from "../memory/bring-along.js";
import { cameFrom, contextOf, contextVersion } from "./context.js";
import { versionOf } from "./profile-setup.js";
import { forgetSideRunsUnder, stopAllSideRuns } from "./btw.js";
import { editPayload, sendPayloadTo, type SdkChannelTarget } from "./channel-target.js";
import {
  SDK_SESSIONS_DIR,
  SDK_WORKSPACE_DIR,
  ensureSdkSessionDir,
  sdkSessionDir,
  workspaceMark,
} from "./session-dirs.js";
import {
  forgetConversations,
  keepConversation,
  keepModel,
  keepTurn,
  loadSdkSessionId,
  loseConversation,
  openConversation,
  storedProvider,
  storedServer,
  type Opened,
  type Place,
} from "./conversation-store.js";
import { adviceFor, contextUse, noteWindow, summaryLimit } from "./compaction.js";
import { handoverSince, wasLimited, conversationFor, currentConversation, hasConversation, type Destination } from "./conversations.js";
import { destinationOf, plannedAgent, plannedProvider, refusedProvider, routerDecides } from "./destination.js";
import { dropFileEdits, noteFileEdits } from "./file-edits.js";
import { readForkOrigin } from "./fork.js";
import { buildHandover, type Handover } from "./handover.js";
import { findOrphans, systemProcSource, type ProcSource, type SweepPlan, type SweepTarget } from "./orphan-sweep.js";
import { closeBrowserFor } from "../browser/manager.js";
import { SdkRelayQueue } from "./relay-queue.js";
import { ActivityTracker } from "./activity.js";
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
} from "./subagent-board.js";
import type { BoardState, SubagentTask, TaskEvent } from "./subagent-board.js";
import { cancelQuestionsFor } from "../agent/questions.js";
import { createLogger } from "../logging/logger.js";
import { formatPlanUsage, latestPlanUsage, rememberPlanUsage } from "./plan-usage.js";
import { computeTurnCost } from "./turn-cost.js";
import { figuresOf, turnMetrics } from "./turn-metrics.js";
import { noteFailing } from "./try-model.js";
import { compactAtNow, type SessionTuning } from "./tuning.js";
import { describeWorkDir, forgetWorkDir, openWorkDir, withoutPaths, type WorkDir } from "./work-dir.js";
import {
  LOCAL_SERVER,
  getModelServer,
  hideAddress,
  serverCost,
  serverTitle,
  serverHost,
  type ModelServer,
  isUpToDate,
} from "../shared/local-model.js";

// ---------------------------------------------------------------------------
// Paths & constants
// ---------------------------------------------------------------------------

const log = createLogger("sdk");

/** Root for SDK session state. */
export const SDK_DIR = path.join(DATA_DIR, "sdk");

// Per-session folders live in their own module (pure path helpers, no db
// import); re-exported here so existing callers keep one import site.
export { SDK_SESSIONS_DIR, SDK_WORKSPACE_DIR, ensureSdkSessionDir, sdkSessionDir };

/** Idle timeout — a session with no traffic for this long is torn down. */
const SDK_IDLE_MS = Number(pickSdkEnv(process.env, "IDLE_MS") || 30 * 60 * 1000);

/** How often to check for idle sessions. */
const IDLE_SWEEP_INTERVAL_MS = 60_000;

/**
 * How long a single turn may run before it is interrupted. A wedged turn used
 * to hang forever with the typing indicator on and no way back except /stop.
 * Interrupt, not kill: the child and its context survive, so "continue" works.
 */
const SDK_TURN_TIMEOUT_MS = turnTimeoutMs();

/**
 * Soft per-turn spend warning (USD). 0 disables. Purely advisory — a session
 * never refuses to run because of cost, it just says so in the channel.
 */
const SDK_TURN_MAX_COST_USD = Number(pickSdkEnv(process.env, "TURN_MAX_COST_USD") || 0);

/** Reaction dropped on a message that steered a turn already in flight. */
const STEER_EMOJI = "↩️";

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
// Who answers
// ---------------------------------------------------------------------------

export { loadSdkSessionId, plannedProvider, refusedProvider, storedProvider, storedServer, type SdkChannelTarget };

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
   * Model for this session, used only when its agent is about to start: a cron
   * job's own, or the router's pick. A running one changes with `/model set`.
   */
  modelOverride?: string;
  /** From a schedule instead of a person. */
  scheduled?: boolean;
  /** From a program the operator set up. The agent goes on talking to the person it was talking to. */
  isFromApp?: boolean;
  /** Its row in db/waiting.ts, for a Discord message. From here on the session looks after it. */
  waitingId?: string;
  /** When (ms) it was logged. An agent that takes over is not told about it twice. */
  loggedAt?: number;
}

/** Every line of the bot's own small print. */
const isStatusLine = (text: string): boolean => text.split("\n").every((line) => line.startsWith("-# "));
/** A status that nobody is to see. */
const UNSEEN: EditableHandle = { update: () => {}, finalize: async () => {} };

/** One message on its way to the agent. */
type Queued = AgentMessage & { userId: string; waitingId?: string; at: number; isFromApp?: boolean; from: StartedBy };

function senderOf({ isFromApp, scheduled, userId, userName }: SdkIncomingMessage): StartedBy {
  if (isFromApp) return { kind: "app", id: userName.replace(/^app /, "") };
  return scheduled ? { kind: "schedule" } : { kind: "person", id: userId };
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

/** A status-line message: plain text, never pinging anyone. */
function statusPayload(content: string): { content: string; allowedMentions: { parse: never[] } } {
  return { content, allowedMentions: { parse: [] } };
}

/** Append the subagent tally to the usage footer, or stand alone without one. */
export function foldSubagentReport(footer: string | null, report: string | null): string | null {
  if (!report) return footer;
  if (!footer) return `-# 🤖 ${report}`;
  const [first, ...rest] = footer.split("\n");
  return [`${first} · ${report}`, ...rest].join("\n");
}

/**
 * What a new model choice did to a running session.
 *
 * "now"    its agent goes on with the new model, and has the whole conversation
 * "later"  another agent takes over once the running turn is done
 * "anew"   it has to be closed; the next message starts the agent that was chosen
 * null     nothing: it runs on that model already
 */
export type ModelSwitch = "now" | "later" | "anew" | null;

/** Outcome of stopping one subagent. */
export type SdkSubagentStopResult = "stopped" | "not_running" | "failed";

type ToolUse = Pick<Extract<AgentEvent, { type: "tool" }>, "name" | "input">;

interface SubagentBoardMessage {
  handle: EditableHandle;
  taskIds: Set<string>;
}

/**
 * Give a running agent another model. False when it ended meanwhile, so that this says
 * nothing. Throws when it refuses the model.
 */
async function switchWhileRunning(agent: AgentSession, { model = "" }: Destination, running: AbortSignal): Promise<boolean> {
  const ended = new Promise<void>((resolve) => running.addEventListener("abort", () => resolve(), { once: true }));
  try {
    await Promise.race([agent.switchModel(model), ended]);
  } catch (err) {
    if (!running.aborted) throw err;
  }
  return !running.aborted;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** How a new key gets to a conversation. The bot reads a server's when an agent starts, and its own when it starts itself. */
const NEW_SERVER_KEY = "Then `/stop` and write again, because a session keeps the key it started with.";
const NEW_KEY = "Then `/restart`, because the bot reads it at the start.";

export class SdkSession {
  readonly channelId: string;
  /** Parent channel when this session is keyed to a thread. */
  parentId: string | null;
  /** Chosen for the agent that starts next: by the first message, or by a switch. */
  private modelOverride: string | undefined;
  /** The first message came from a schedule. */
  private scheduled = false;
  /** So did the whole conversation: nobody has talked in it yet. */
  isScheduled = false;
  /** Fingerprint of the instructions the agent was started with. */
  private instructions = "";

  private target: SdkChannelTarget;
  /** The session is stopped. */
  private stopped = new AbortController();
  /** End the running agent, and nothing else. */
  private endAgent: () => void = () => {};
  /** Aborted once the running agent is to end. */
  private running: AbortSignal | undefined;
  /** Where the running agent was started, or switched to since. Settled before it starts. */
  private at: Destination | undefined;
  /** Another agent takes over after the running turn. Until then new messages wait. */
  private moving = false;
  /** Changes of the model come one after another, each with what the one before left. */
  private changing: Promise<unknown> = Promise.resolve();
  /** The agent has been given another model, and has not said yet that it uses it. */
  private switched = false;
  /** What the agent missed. Goes in front of its first message. */
  private handover: Handover | undefined;

  private queue: Queued[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private started = false;
  /** The model server it runs on instead of the cloud. Decided when the agent starts. */
  private local: ModelServer | undefined;

  private turnActive = false;
  /** Who the running work is for. It stays when another agent goes on with it. */
  private worksFor: StartedBy | undefined;
  /** interrupt() ended the turn: who, or what. */
  private interruptedBy: "person" | "limit" | undefined;
  /** An app's messages that the agent still had when a person interrupted. It cannot give them back, so it is stopped again when it begins with them. */
  private hasUnwanted = false;
  /** The profile that the agent was started with, as it was then. */
  private profileThen: string | undefined;
  /** The context it was in then. */
  private contextThen: string | undefined;
  /** The key box as it was when its agent began. Unset for one with a profile, which gets no keys. */
  private keysThen: string | undefined;
  /** Who, or what, closed the session. */
  private closedBy: HowItEnded = "person";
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
  /** The live status line for the current stretch of tool work. */
  private activity: { tracker: ActivityTracker; handle: EditableHandle } | null = null;

  /** The running agent, to interrupt it or stop a subagent. */
  private agent: AgentSession | null = null;
  /** `/cache`, `/effort` and when to summarise, as the running agent has them. */
  private tuning: SessionTuning = {};
  /** When its conversation is summarised, as the running agent has it. */
  get compactAt(): CompactAt {
    return this.tuning.compactAt ?? compactAtNow();
  }

  /**
   * Model the child reports in its `system/init` handshake — what is actually
   * running, not what we asked for. Null until the handshake lands and reset
   * whenever a new child spawns, so it can never carry a stale value across a
   * resume or an escalate-restart. Every model indicator reads this field only.
   */
  private activeModel: string | null = null;
  /**
   * The thread this conversation was copied from by `/fork`, read when the agent
   * starts. Logged with each turn, so a fork's metrics can be told apart from
   * (or added to) the original's: its first turns pay to cache the copied context.
   */
  private forkedFrom: string | null = null;
  /** `message.model` of each main-agent assistant reply this turn; reset in endTurn(). */
  private turnModels: string[] = [];
  /** The models it was given up for another one during this turn; reset with it. */
  private earlierModels: string[] = [];
  /** How often the conversation was summarised during this turn; reset with it. */
  private summaries = 0;
  /** The channel was told that a summary leaves too little room. Once is enough. */
  private saidLittleRoom = false;
  /**
   * React callbacks for messages submitted before the handshake reported the
   * model. Drained (and reacted) the moment `activeModel` is known.
   */
  private pendingModelReacts: Array<(emoji: string) => Promise<unknown>> = [];
  /** Messages the agent was handed and has not dealt with. Another one gets them when it cannot. */
  private pendingReplay: Queued[] = [];
  /** The messages not answered yet that have a row in db/waiting.ts: that row's id, by the message's. */
  private waiting = new Map<string, string>();
  /** The messages the agent has seen and not answered. */
  private seen = new Set<string>();
  /** Whether it says so at all. If it ever stops doing that, it may have seen everything. */
  private saysWhatItSaw = false;
  /** Conversation row + channel name for logging, from the latest message. */
  private logSessionId?: string;
  private logChannelName?: string;
  /** Assistant text relayed so far this turn, joined into one row at `result`. */
  private turnText: string[] = [];
  /** tool_use id -> short tool name, so we can label failed results. */
  private toolNames = new Map<string, string>();
  /** Cost the last result reported — the SDK's total is cumulative. */
  private lastCostUsd = 0;
  /** Who answers in this session. Decided when it starts. */
  private provider: AgentProvider = PROVIDERS[0];
  /** Runs on a subscription, so dollar figures are not a bill. */
  private onPlan = false;
  /** The channel's project as this session has it. Settled before the agent starts. */
  private work: WorkDir | undefined;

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

  private whereabouts(): ThreadPlace {
    return { ...this.place(), guildId: this.target.guildId };
  }

  private place(): Place {
    return { channelId: this.channelId, parentId: this.parentId };
  }

  private seat(): Seat {
    const { target, provider, local, work } = this;
    return { ...this.place(), target, provider, local, work, model: this.at?.model ?? "" };
  }

  /** Where the agent works: the channel's project, or the session's own folder. */
  private cwd(): string {
    return seatDir({ ...this.place(), work: this.work });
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

  /** Stopped, or ended by itself. */
  private get isOver(): boolean {
    return this.closed || this.stopped.signal.aborted;
  }

  /** For who may be answered here, and for the context. */
  get spot(): { id: string; channelId: string; parentId: string | null; guildId: string | null } {
    const { channelId, parentId, target } = this;
    return { id: channelId, channelId, parentId, guildId: target.guildId ?? null };
  }

  /** Closing it now would cut something off: a turn, or a subagent in the background. */
  private get isWorking(): boolean {
    return this.isBusy || liveTaskIds(this.tasks).length > 0;
  }

  /**
   * Switch to the current `/cache`, `/effort` and `/autocompact`. Null when nothing
   * changes for this session.
   */
  async applyTuning(): Promise<"updated" | "reopen" | "later" | null> {
    if (this.closed || !this.agent) return null;
    // Only the next agent gets what the config says now.
    if (this.local && !isUpToDate(this.local)) return this.isWorking ? "later" : "reopen";
    const want = wantedTuning(this.seat());
    const { tuning } = this;
    if (want.cache === tuning.cache && want.effort === tuning.effort && want.compactAt === tuning.compactAt) return null;
    try {
      await this.agent.retune(want);
      this.tuning = want;
      return "updated";
    } catch (err) {
      log.info("New session settings wait for the agent's next start", { channelId: this.channelId, reason: String(err) });
      return this.isWorking ? "later" : "reopen";
    }
  }

  /**
   * Go on with whoever the settings name now, or with `chosen`. Throws when the agent
   * refuses the model, and then stays with the one it has.
   */
  applyModel(chosen?: string): Promise<ModelSwitch> {
    const mine = this.changing.then(() => this.changeModel(chosen));
    this.changing = mine.catch(() => {});
    return mine;
  }

  private async changeModel(chosen?: string): Promise<ModelSwitch> {
    if (this.isOver || !this.started) return "anew";
    const planned = plannedAgent(this.channelId, this.parentId);
    const model = chosen ?? planned.pinned;
    const { at, agent, running } = this;
    if (!at || !running || running.aborted) {
      // The next agent is still to be chosen, and that goes by the settings and this.
      this.modelOverride = model;
      return "now";
    }

    const to = destinationOf(planned, chosen);
    const isSameAgent = to.provider === at.provider && to.server === at.server && (!this.local || isUpToDate(this.local));
    // The router picks for the next message, and only when an agent starts.
    if (isSameAgent && agent && (chosen || !routerDecides(planned))) {
      if (to.model === at.model) {
        this.modelOverride = model;
        return this.stay() ? "now" : null;
      }
      if (this.goesOnWith(to)) {
        const isRunning = await switchWhileRunning(agent, to, running);
        if (!isRunning) return this.changeModel(chosen);
        this.goOnWith(to, model);
        return "now";
      }
    }
    return this.move(model);
  }

  /** The running agent has taken the model. */
  private goOnWith(to: Destination, model: string | undefined): void {
    this.stay();
    if (this.isBusy && this.activeModel) this.earlierModels = [...this.earlierModels, this.activeModel];
    this.switched = true;
    this.at = to;
    this.modelOverride = model;
    // Before `ready` there is no conversation to keep it with; that brings it along.
    if (this.sdkSessionId) keepModel(this.place(), to.model);
  }

  /** Somebody else takes over: after the running turn, or at once when there is none. */
  private move(model: string | undefined): ModelSwitch {
    if (!this.isBusy && this.queue.length + this.pendingReplay.length === 0) return "anew";
    this.modelOverride = model;
    this.moving = true;
    if (this.isBusy && this.agent) return "later";
    this.endAgent();
    return "now";
  }

  /** Does the running conversation have room in that model? */
  private goesOnWith(to: Destination): boolean {
    const settings = getChannelConfig(this.channelId)?.settings;
    return !currentConversation(settings) || conversationFor(settings, to)?.sdkSessionId === this.sdkSessionId;
  }

  /** Call off a move. False when there was none. */
  private stay(): boolean {
    if (!this.moving) return false;
    this.moving = false;
    this.turnAway(); // these came in for the other agent
    this.wakeAgent();
    return true;
  }

  /** Is its model settled, so that nobody has to pick one for the next message? */
  get hasModel(): boolean {
    return !this.closed && !(this.moving && this.modelOverride === undefined);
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
    // Here, because subagent steers, browser notes and jobs do not pass messages.ts.
    const refused = this.refuses(message);
    if (refused) {
      this.sayProblem(`-# ${refusalNote(refused)}`);
      if (message.waitingId) forgetWaiting([message.waitingId]);
      if (!this.started) removeSession(this.channelId, this);
      if (!this.turnActive) threadEvents.emit("ended", { ...this.whereabouts(), how: "error" });
      return;
    }
    this.hasUnwanted = false; // the next turn is for this one too
    // An app that has something new every few minutes must not keep a turn alive that hangs.
    const joinsTurn = message.isFromApp === true && this.turnActive;
    if (!joinsTurn) this.lastActivityAt = Date.now();
    if (!message.isFromApp || !this.lastUserId) this.lastUserId = message.userId;
    // A job's model is for a session of its own. It does not undo what somebody has just chosen here.
    if (!this.hasAgent && message.modelOverride && !(this.moving && message.scheduled)) {
      this.modelOverride = message.modelOverride;
    }
    if (!this.started) this.scheduled = message.scheduled === true;
    if (message.logSessionId) this.logSessionId = message.logSessionId;
    if (message.channelName) this.logChannelName = message.channelName;

    // A steer is a message that lands after the turn already started talking.
    // Messages fired back-to-back before any output are just batched input, so
    // they are deliberately not marked.
    // An app has a line of its own.
    const steered = this.turnActive && this.sawTurnOutput && !this.moving && !message.isFromApp;

    const id = randomUUID();
    const from = senderOf(message);
    this.queue.push({
      id,
      userId: message.userId,
      text: this.profile ? asSaidWithProfile({ ...message, from }) : `[${message.userName}]: ${message.text}`,
      waitingId: message.waitingId,
      at: message.loggedAt ?? Date.now(),
      isFromApp: message.isFromApp,
      from,
    });
    if (message.waitingId) this.waiting.set(id, message.waitingId);

    if (!joinsTurn) this.beginTurn(from);
    this.markModel(message.react);
    this.wakeAgent();

    if (steered && !this.isQuiet) {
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
   * Before the first handshake, and while another model is about to take over, it is
   * genuinely unknown, so the react is parked and applied by `reportModel()` once
   * the agent says what it is.
   */
  private markModel(react: SdkIncomingMessage["react"]): void {
    if (!react || this.isQuiet) return;
    if (this.activeModel === null || this.moving || this.switched) {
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
  private reportModel(model: string | null): void {
    const before = this.activeModel;
    this.activeModel = model;
    this.switched = false;
    const label = this.activeModel ? `\`${shortModelName(this.activeModel)}\`` : "unknown";
    const { local } = this;
    if (!before || before !== this.activeModel) {
      this.say(
        local
          ? `-# ${local.emoji} running ${local.name === LOCAL_SERVER ? "locally on" : `on ${serverTitle(local.name)},`} ${label} ` +
              `(${serverHost(local)}) — ${local.lean ? "lean mode, no skills" : "full tools"}`
          : `-# ${modelFamilyEmoji(this.activeModel)} running on ${label} · ${providerLabel(this.provider)}`,
      );
      console.log(`[sdk] ${this.channelId} running on ${this.activeModel ?? "unknown"}`);
    }
    // Those messages wait for the next agent.
    if (this.moving) return;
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

  /** Where its agent is. Undefined before the first one started. */
  get destination(): Destination | undefined {
    return this.at;
  }

  /** Name of the model server it runs on. */
  get server(): string | undefined {
    return this.local?.name;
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
   * The agent and its context survive: it simply returns control and waits for
   * the next message. Our own pending queue is dropped here, except for what waits
   * for another agent: that one begins now. What was already handed over may still
   * run, and is reported back via `stillQueued`.
   */
  async interrupt(by: "person" | "limit" = "person"): Promise<SdkInterruptResult> {
    const held = new Set(this.moving ? this.queue.flatMap(({ id, isFromApp }) => (isFromApp && by === "person" ? [] : [id])) : []);
    const dropped = this.queue.length - held.size;
    const lastTool = this.lastToolName;
    this.forget(this.queue.flatMap(({ id }) => (held.has(id) ? [] : [id])));
    this.queue = this.queue.filter(({ id }) => held.has(id));
    // Not what comes in while this waits for the agent.
    const handedOver = [...this.waiting.keys()].filter((id) => !held.has(id));
    const wasGiven = this.pendingReplay;
    this.lastActivityAt = Date.now();
    cancelQuestionsFor(this.channelId);

    const agent = this.agent;
    if (this.closed || !agent) {
      this.forget(handedOver);
      this.endTurn({ how: by });
      return { ok: false, dropped, stillQueued: [], lastTool };
    }

    this.interruptedBy = this.turnActive ? by : undefined;
    try {
      const receipt = await agent.interrupt();
      const stillQueued = by === "person" ? this.withoutApps(receipt.stillQueued) : receipt.stillQueued;
      this.forget(handedOver.filter((id) => !stillQueued.includes(id)));
      this.pendingReplay = this.pendingReplay.filter((one) => !wasGiven.includes(one) || stillQueued.includes(one.id));
      // Not when the next agent is at work already.
      if (this.agent === agent) {
        this.endTurn({ how: by });
        if (this.moving) this.endAgent();
      }
      return { ok: true, dropped, stillQueued, lastTool };
    } catch (err) {
      this.interruptedBy = undefined;
      console.error(
        `[sdk] interrupt failed for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
      return { ok: false, dropped, stillQueued: [], lastTool };
    }
  }

  /**
   * What an app wants is on hold once a person interrupts, so it is not to run after all.
   * With a person's message it does: the agent takes both in one turn.
   */
  private withoutApps(stillQueued: string[]): string[] {
    const left = this.pendingReplay.filter(({ id }) => stillQueued.includes(id));
    this.hasUnwanted = left.length > 0 && left.every(({ isFromApp }) => isFromApp);
    return this.hasUnwanted ? [] : stillQueued;
  }

  private dropUnwanted(): void {
    if (!this.hasUnwanted) return;
    this.hasUnwanted = false;
    void this.interrupt();
  }

  /** Turn is over: flush output, stop typing, reset per-turn markers. */
  /** Mark a turn as running: typing indicator on, watchdog armed. */
  private beginTurn(by: StartedBy): void {
    // One that joins a turn somebody has just interrupted does not undo that.
    if (!this.turnActive) this.interruptedBy = undefined;
    this.turnActive = true;
    if (!this.worksFor) {
      this.worksFor = by;
      threadEvents.emit("started", { ...this.whereabouts(), by });
    }
    this.startTyping();
    this.armTurnWatchdog();
  }

  /**
   * The agent is in a turn. `submit()` does not know of every one: a message can come too
   * late for the turn before, and Claude begins one by itself when a command or a
   * subagent it had left running ends.
   */
  private noteTurn(): void {
    if (this.turnActive || this.closed || this.moving) return;
    this.beginTurn(this.pendingReplay[0]?.from ?? { kind: "agent" });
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
      this.sayProblem(
        `-# ⏱️ turn ran past ${minutes}m — interrupting it. The session keeps its context, so say "continue" to resume.`,
      );
      void this.interrupt("limit");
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

  /** `how`: absent when the work goes on, with another agent or another conversation. */
  private endTurn({ how, usage }: { how?: HowItEnded; usage?: TurnUsage } = {}): void {
    // Before the flags reset: an interrupted or errored turn still said things,
    // and logTurn() clears its own buffer, so this is safe to call on every path.
    const reply = this.turnText.join("\n\n");
    // Before `keepTotals()` moves the cost baseline on, so the cost is this turn's alone.
    const metrics = usage && this.metricsOf(usage);
    this.logTurn(metrics);
    if (metrics) threadEvents.emit("used", { ...this.whereabouts(), figures: figuresOf(metrics) });
    this.clearTurnWatchdog();
    this.turnActive = false;
    this.turnModels = [];
    this.earlierModels = [];
    this.summaries = 0;
    this.sawTurnOutput = false;
    this.steerCount = 0;
    this.closeActivity();
    this.closeTurnBoard();
    this.stopTyping();
    // The debounce must never outlive the turn, or the tail of a transcript
    // sits in the buffer until the next message arrives.
    void this.outbound.flush();
    // Names a new thread after its first reply; a no-op on every later turn. Never on a
    // model server: the title comes from the provider's own connection.
    if (!this.local) void maybeTitleThread(this.target, reply, createTitler(this.provider, () => smallModelFor(this.provider)));
    if (how) this.reportEnd(how);
  }

  /** Once for all the work since `started`. While the bot goes down nobody can say how it ended. */
  private reportEnd(how: HowItEnded): void {
    const by = this.worksFor;
    this.worksFor = undefined;
    if (by && !isRestarting()) threadEvents.emit("ended", { ...this.whereabouts(), how, by });
  }

  /**
   * Stop the session and kill its child process. `notice` is relayed to the
   * channel first, so a teardown the user did not ask for (an idle reap) can
   * explain itself. `by`: how a turn that is running ends with it.
   */
  async stop(reason = "stopped", { notice, by = "person" }: { notice?: string; by?: HowItEnded } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closedBy = by;
    // Now: by the time the agent is gone, another session may be at work here.
    this.reportEnd(by);
    this.leaveWaiting();
    cancelQuestionsFor(this.channelId); // now: by the time the child is gone, a new session may be asking
    this.stopTyping();
    this.clearTurnWatchdog();
    this.pendingModelReacts = [];

    this.closeActivity();
    if (notice) this.say(notice);

    this.stopped.abort();
    this.endAgent();

    console.log(`[sdk] session for channel ${this.channelId} ${reason}`);
    if (this.loop) {
      await this.loop.catch(() => {});
    }
    // Before the relay closes, so the browser board's final edit still lands.
    await closeBrowserFor(this.channelId, `session ${reason}`).catch(() => false);
    await this.outbound.close();
  }

  // -------------------------------------------------------------------------
  // Messages waiting for their answer
  // -------------------------------------------------------------------------

  /** The rows of these messages. This session does not look after them any more. */
  private release(messages: Iterable<string>): string[] {
    const rows: string[] = [];
    for (const id of messages) {
      const row = this.waiting.get(id);
      if (row) rows.push(row);
      this.waiting.delete(id);
      this.seen.delete(id);
    }
    return rows;
  }

  /** Has the agent shown nothing yet that it could have done about this message? */
  private isUntouched(id: string): boolean {
    return !this.sawTurnOutput || (this.saysWhatItSaw && !this.seen.has(id));
  }

  private forget(messages: Iterable<string>): void {
    forgetWaiting(this.release(messages));
  }

  /**
   * The session ends. When the whole bot does, the next start sees to the messages
   * that are left. Its agent ends with it, so one it has done nothing about can be
   * answered then. Otherwise somebody ended the session on purpose.
   */
  private leaveWaiting(): void {
    if (!isRestarting()) return this.forget([...this.waiting.keys()]);
    markNotStarted(this.release([...this.waiting.keys()].filter((id) => this.isUntouched(id))));
    this.release([...this.waiting.keys()]);
  }

  // -------------------------------------------------------------------------
  // Streaming input generator
  // -------------------------------------------------------------------------

  /** Let the agent look at the queue again. */
  private wakeAgent(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** What one agent is given, until it is ended. */
  private async *messages(ended: AbortSignal): AsyncGenerator<AgentMessage> {
    while (!ended.aborted) {
      while (this.queue.length > 0 && !this.moving && !ended.aborted) {
        const next = this.queue.shift()!;
        this.pendingReplay.push(next);
        if (this.pendingReplay.length > REPLAY_LIMIT) this.pendingReplay.shift();
        // Before it is out of our hands: after a crash the agent can go on for a while.
        if (next.waitingId) markStarted(next.waitingId, this.channelId);
        const before = this.handover ? `${this.handover.text}\n\n` : "";
        this.handover = undefined;
        yield { id: next.id, text: before + next.text };
      }
      if (ended.aborted) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Main loop
  // -------------------------------------------------------------------------

  private modelEmoji(): string {
    return this.local && this.activeModel ? this.local.emoji : modelFamilyEmoji(this.activeModel);
  }

  /** An agent is at work, or about to be, and new messages are for it. */
  private get hasAgent(): boolean {
    return this.started && !this.moving;
  }

  private refuses(message: SdkIncomingMessage): AgentProvider | undefined {
    if (!this.hasAgent) return refusedProvider(message.userId, this.channelId, this.parentId, message.modelOverride);
    return this.mayAsk(message) ? undefined : this.provider;
  }

  /** May this person use the agent that answers now? */
  private mayAsk({ userId }: { userId: string }): boolean {
    return this.local !== undefined || mayUse(userId, this.provider);
  }

  /**
   * Drop the waiting messages of people who may not use the agent that answers now. They
   * came in while another one did, or was about to.
   */
  private turnAway(): void {
    // An app's message does not change who the agent talks to, and that can be somebody of before.
    if (this.lastUserId && !this.mayAsk({ userId: this.lastUserId })) this.lastUserId = this.queue.at(-1)?.userId ?? this.lastUserId;
    const refused = this.queue.filter((message) => !this.mayAsk(message));
    if (refused.length === 0) return;
    this.queue = this.queue.filter((message) => !refused.includes(message));
    this.forget(refused.map(({ id }) => id));
    this.lastUserId = this.queue.at(-1)?.userId ?? this.lastUserId;
    this.sayProblem(`-# ${refusalNote(this.provider)}`);
  }

  /**
   * Make the folder the agent works in ready. False when there is no starting:
   * in another folder it could change files nobody meant.
   */
  private async settleWorkDir(): Promise<boolean> {
    try {
      const { signal } = this.stopped;
      const stopped = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      // A model that its server did not list the last time may be there by now.
      const asked = askAboutUnlisted(plannedAgent(this.channelId, this.parentId, this.modelOverride).server ?? "");
      // Whoever stops the session does not have to wait for git, which goes on by itself.
      const opened = await Promise.race([
        openWorkDir({ channelId: this.channelId, parentId: this.parentId }, () => !this.closed).then(async (dir) => {
          await asked;
          return dir;
        }),
        stopped,
      ]);
      if (!opened || this.closed) return false;
      this.work = opened.work;
      if (opened.work && opened.isNew) this.say(`-# 📁 ${describeWorkDir(opened.work)}`);
      return true;
    } catch (err) {
      log.error("Could not open the project folder", err, { channelId: this.channelId });
      this.sayProblem(`⚠️ I did not start. ${withoutPaths(err instanceof Error ? err.message : String(err))}`);
      return false;
    }
  }

  /**
   * Settle who answers now. A model server is looked up here: one that cannot be used
   * throws, and the channel is told why. Never the cloud instead.
   */
  private chooseAgent(): Destination {
    needKnownProfiles();
    const planned = plannedAgent(this.channelId, this.parentId, this.modelOverride);
    const local = planned.server === undefined ? undefined : getModelServer(planned.server);
    const at = destinationOf(planned, this.modelOverride);
    this.at = at;
    this.provider = planned.provider;
    this.local = local;
    this.onPlan = !local && this.provider.auth() === "plan";
    return at;
  }

  /** Since when (ms) there are messages that no agent has. */
  private firstWaiting(): number {
    return Math.min(Date.now(), ...this.queue.map(({ at }) => at));
  }

  /** What the agent has to be told before its first message. */
  private async catchUp({ behindSince }: Opened): Promise<Handover | undefined> {
    if (behindSince === undefined) return undefined;
    try {
      return await buildHandover({
        channelId: this.channelId,
        settings: getChannelConfig(this.channelId)?.settings,
        since: handoverSince(getChannelConfig(this.channelId)?.settings, behindSince),
        until: this.firstWaiting(),
        window: this.at?.window,
        hasHistoryTool: !this.local?.lean && !this.profile,
        work: this.work,
      });
    } catch (err) {
      // It can still answer. The channel hears that it knows nothing of what came before.
      log.error("Could not collect the earlier messages", err, { channelId: this.channelId });
      return undefined;
    }
  }

  /** A line for the channel when it is not simply the same conversation going on. */
  private sayWhoTakesOver({ resume, moved }: Opened, isLost: boolean): void {
    const included = this.handover?.included ?? 0;
    const count = `${included} ${included === 1 ? "message" : "messages"}`;
    if (isLost && !resume) {
      const start = included > 0 ? `with the last ${count} of this thread` : "(earlier context is gone)";
      this.say(`-# ⚠️ couldn't resume the previous session — starting a fresh one ${start}`);
      return;
    }
    if (!moved) return;
    const who = this.local ? this.local.name : this.provider.label;
    if (resume) this.say(`-# 🔀 back to ${who}'s own conversation here${included > 0 ? `, with ${count} from meanwhile` : ""}`);
    else this.say(`-# 🔀 ${who} takes over ${included > 0 ? `with the last ${count} of this thread` : "without the earlier messages"}`);
  }

  /** Start the agent, on the stored conversation when there is one. */
  private startAgent({ resume }: Opened, abort: AbortController): AgentSession {
    // A resumed conversation's running total includes what it cost before.
    this.lastCostUsd = resume?.sdkCostUsd ?? 0;
    // The marker goes with the conversation, so a cleared fork no longer counts as one.
    this.forkedFrom = resume ? readForkOrigin(getChannelConfig(this.channelId)?.settings)?.channelId ?? null : null;
    this.profileThen = versionOf(this.profile);
    // Not from a thread whose agent is still there: it writes where it was told to.
    const quiet = cameFrom(this.spot).filter((id) => id === this.channelId || !hasLiveSdkSession(id));
    if (!this.profile) bringMemoryAlong(quiet, contextOf(this.spot));
    this.contextThen = contextVersion(this.spot);
    this.keysThen = this.profile ? undefined : keysVersion();
    const { instructionsHash, options } = setUpAgent(this.seat(), {
      isBusy: isSdkSessionBusy,
      // A getter, not a value: the server is built once but the person
      // talking changes, and ask_user must follow them.
      getUserId: this.currentUserId,
      getSpeaker: this.speaker,
      takesKeys: () => this.agent?.giveKeys !== undefined,
      openEditable: (payload) => this.outbound.pushEditable(payload),
      submitChat: (text, userId, userName) => {
        const message = { text, userId, userName, logSessionId: this.logSessionId, channelName: this.logChannelName };
        // A browser that was handed back is this agent's, and goes with it.
        if (this.closed || this.hasOldProfile) submitToSdkSession(this.target, message);
        else this.submit(message);
      },
    });
    this.instructions = instructionsHash;
    this.tuning = options.tuning;
    // A job that posts in a chat goes on with that chat.
    this.isScheduled = this.scheduled && resume === undefined;
    return this.provider.start({
      ...options,
      messages: this.messages(abort.signal),
      abort,
      resume: resume?.sdkSessionId,
      newInstructions: resume !== undefined && resume.instructionsHash !== instructionsHash,
      scheduled: this.isScheduled,
    });
  }

  /** Run one agent after another, until the session ends. */
  private async run(): Promise<void> {
    ensureSdkDirs();
    // The name goes into the agent's notes, which it takes for instructions.
    ensureSdkSessionDir(this.channelId, this.parentId, wasLimited(getChannelConfig(this.channelId)?.settings) ? undefined : this.logChannelName);

    try {
      if (!(await this.settleWorkDir())) {
        this.endTurn({ how: this.howItStopped() });
        return;
      }
      let ended = await this.runAgent(false);
      while (ended !== "over") ended = await this.runAgent(ended === "lost");
    } finally {
      // It ended by itself. The channel was told of an error, so nobody is left waiting.
      if (!this.closed && !isRestarting()) this.forget([...this.waiting.keys()]);
      removeSession(this.channelId, this);
      this.stopped.abort();
    }
  }

  /**
   * Run one agent until it ends. Afterwards another one may have to go on:
   *
   * "moved"  the thread was given to another agent, and messages are waiting for it
   * "lost"   the agent has pruned the stored conversation, or it was on another
   *          machine. It is forgotten, and what was never answered goes to a new one
   */
  private async runAgent(isLost: boolean): Promise<"over" | "moved" | "lost"> {
    const abort = new AbortController();
    this.endAgent = () => {
      abort.abort();
      this.wakeAgent();
    };
    this.running = abort.signal;
    this.activeModel = null;
    this.sdkSessionId = undefined;
    this.saysWhatItSaw = false;
    // The end of the agent before has just marked the session idle.
    if (this.queue.length > 0) this.beginTurn(this.queue[0].from);

    let opened: Opened | undefined;
    let ended: "over" | "moved" | "lost" = "over";
    try {
      const at = this.chooseAgent();
      this.turnAway();
      if (this.queue.length === 0) return this.closeUnasked();
      opened = openConversation(this.place(), at, this.firstWaiting());
      this.sdkSessionId = opened.resume?.sdkSessionId;
      this.handover = await this.catchUp(opened);
      if (this.closed) return "over";
      if (this.moving) return (ended = this.moveOn(abort.signal));
      this.sayWhoTakesOver(opened, isLost);
      console.log(
        `[sdk] starting ${this.provider.label} session for channel ${this.channelId} (cwd=${this.cwd()}${this.sdkSessionId ? `, resume=${this.sdkSessionId}` : ""})`,
      );
      const agent = this.startAgent(opened, abort);
      this.agent = agent;
      for await (const event of agent) {
        this.lastActivityAt = Date.now();
        this.handle(this.withoutAddress(event));
      }
      return this.moving && !this.closed ? (ended = this.moveOn(abort.signal)) : "over";
    } catch (err) {
      if (this.closed) return "over";
      // Ended on purpose, which some agents call an error.
      if (this.moving && abort.signal.aborted) return (ended = this.moveOn(abort.signal));
      this.logFailure(err, opened);
      this.noteFailing();
      if (err instanceof ConversationGoneError && opened?.resume) {
        loseConversation(this.place(), this.local?.name);
        this.moving = false; // who goes on is settled anew
        this.requeueForReplay();
        return (ended = "lost");
      }
      const detail = this.withoutAddress(err instanceof Error ? err.message : String(err));
      this.sayProblem(`⚠️ SDK session error: ${detail.slice(0, 500)}`);
      return this.moving ? (ended = this.moveOn(abort.signal)) : "over";
    } finally {
      this.agent = null;
      this.at = undefined;
      if (!this.closed) cancelQuestionsFor(this.channelId); // crashed: nobody is waiting for an answer
      this.endTurn(ended === "over" ? { how: this.howItStopped() } : {});
      // However it ended, nobody listens to the agent any more.
      this.endAgent();
    }
  }

  /** How a turn ends with its agent. One that ends by itself has failed. */
  private howItStopped(): HowItEnded {
    return this.closed ? this.closedBy : "error";
  }

  /** Nobody is waiting for an answer. The next message starts a session of its own. */
  private closeUnasked(): "over" {
    void this.stop("closed without a message", { by: "error" });
    return "over";
  }

  /** The agent before is done. Without a message for the next one, that starts with the next message. */
  private moveOn(ended: AbortSignal): "over" | "moved" {
    this.moving = false;
    this.scheduled = false;
    // It ended by itself, in the middle of these. Another agent would do again what is done already.
    if (!ended.aborted && this.dropBegun()) this.endTurn({ how: "error" });
    for (const taskId of liveTaskIds(this.tasks)) {
      this.onTaskEvent({ kind: "notification", taskId, status: "stopped", summary: "ended with its agent" });
    }
    this.requeueForReplay();
    return this.queue.length > 0 ? "moved" : this.closeUnasked();
  }

  /** Forget the messages the agent has begun to work on. */
  private dropBegun(): boolean {
    const begun = this.pendingReplay.filter(({ id }) => !this.isUntouched(id));
    this.pendingReplay = this.pendingReplay.filter((message) => !begun.includes(message));
    this.forget(begun.map(({ id }) => id));
    return begun.length > 0;
  }

  private logFailure(err: unknown, opened: Opened | undefined): void {
    // The log too: /logs shows it in Discord.
    const logged = this.local ? this.withoutAddress(String((err as Error)?.stack ?? err)) : err;
    log.error("SDK session error", logged, {
      channelId: this.channelId,
      sdkSessionId: this.sdkSessionId,
      resumed: opened?.resume !== undefined,
    });
  }

  /** What comes from the agent, fit for the channel and the database. */
  private withoutAddress<T>(said: T): T {
    return this.local ? hideAddress(said, this.local) : said;
  }

  /**
   * Put the messages an agent was handed and did nothing about back at the front of
   * the queue, so that the next one does the work that was asked for.
   */
  private requeueForReplay(): void {
    for (const { id } of this.pendingReplay) this.seen.delete(id);
    this.queue = [...this.pendingReplay, ...this.queue];
    this.pendingReplay = [];
  }

  // -------------------------------------------------------------------------
  // What the agent reports, to Discord
  // -------------------------------------------------------------------------

  private handle(event: AgentEvent): void {
    switch (event.type) {
      case "ready":
        // Not the first one: an agent can say it is up before it has anything to do.
        if (this.activeModel !== null) this.noteTurn();
        this.reportModel(event.model);
        // Once stopped, never: /clear has just dropped the id.
        if (event.sessionId && !this.closed) {
          this.sdkSessionId = event.sessionId;
          keepConversation(this.place(), {
            sdkSessionId: event.sessionId,
            provider: this.provider.id,
            server: this.local?.name ?? false,
            model: this.at?.model,
            profile: this.at?.profile,
            instructionsHash: event.missedInstructions ? undefined : this.instructions,
          });
          console.log(`[sdk] session id ${event.sessionId} for ${this.channelId}`);
        }
        this.dropUnwanted();
        return;
      case "model":
        this.turnModels.push(event.model);
        return;
      case "text": {
        const text = event.text.trim();
        // Strangers are told of an error in other words, at the end of the turn.
        if (!text || (event.isError && this.isQuiet)) return;
        this.sawTurnOutput = true;
        this.turnText.push(text);
        // Close the status line first, so it reads as "what led up to this".
        this.closeActivity();
        this.outbound.push(text);
        return;
      }
      case "tool":
        this.sawTurnOutput = true;
        this.lastToolName = event.name.replace(/^mcp__discordclaw__/, "");
        if (event.id) this.rememberToolName(event.id, this.lastToolName);
        this.relayToolUse(event);
        noteFileEdits(event, { ...this.place(), guildId: this.target.guildId, cwd: this.cwd(), work: this.work });
        return;
      case "tool-failed":
        this.relayToolFailure(event);
        dropFileEdits(this.channelId, event.id);
        return;
      case "subagent":
        this.onTaskEvent(event.event);
        return;
      case "plan-usage":
        rememberPlanUsage(this.provider.id, event.usage);
        return;
      case "key-refused":
        this.sayProgress(`-# ⚠️ ${event.problem} ${this.local ? NEW_SERVER_KEY : NEW_KEY}`);
        return;
      case "compacted":
        this.noteSummary(event);
        return;
      case "turn-end":
        this.finishTurn(event);
        return;
      case "taken":
        this.saysWhatItSaw = true;
        for (const id of event.messages) this.seen.add(id);
        this.noteTurn();
        return;
      case "answered": {
        this.pendingReplay = this.pendingReplay.filter(({ id }) => !event.messages.includes(id));
        const rows = this.release(event.messages);
        // Once Discord has the answer, not before: a long one takes a while to send.
        void this.outbound.flush().then(() => forgetWaiting(rows));
        return;
      }
    }
  }

  /**
   * A tool that fails mid-turn is otherwise invisible: the model sees the error
   * and may quietly work around it, leaving the channel with a gap.
   */
  private relayToolFailure(event: { id?: string; detail: string }): void {
    this.sawTurnOutput = true;
    if (this.activity) {
      // Folded into the tally rather than a line of its own.
      this.activity.tracker.fail();
      this.activity.handle.update(statusPayload(this.activity.tracker.renderLive()));
      return;
    }
    const name = (event.id && this.toolNames.get(event.id)) || "tool";
    this.sayProgress(`-# ⚠️ **${name}** failed${event.detail ? ` · ${event.detail}` : ""}`);
  }

  /**
   * The agent made room. Often is a sign of a limit that is too low: what stays after a
   * summary then fills most of it. That is said at the first one, because an agent that
   * has to do this again and again gives up in the middle of its work.
   */
  private noteSummary({ before, after }: { before?: number; after?: number }): void {
    this.summaries += 1;
    const limit = this.at && summaryLimit(this.at, this.compactAt);
    const sizes = [
      ...(before === undefined ? [] : [`at ${fmtSize(before)} tokens`]),
      ...(limit === undefined ? [] : [`limit ${fmtSize(limit)}`]),
      ...(after === undefined ? [] : [`${fmtSize(after)} left`]),
    ];
    log.info(`Conversation summarised${sizes.length > 0 ? `: ${sizes.join(", ")}` : ""}`, {
      channelId: this.channelId, model: this.activeModel, before, after, limit, inThisTurn: this.summaries,
    });

    // The model list can be wrong about a model's size. The agent acted on what it knows.
    const known = [limit, before].filter((tokens) => tokens !== undefined);
    if (this.saidLittleRoom || after === undefined || known.length === 0 || !this.at) return;
    const real = Math.min(...known);
    if (!hasLittleRoom(real, after)) return;
    this.saidLittleRoom = true;
    const problem = `Little room here: right after a summary this conversation still fills ${fmtSize(after)} of the ${fmtSize(real)} tokens at which it is summarised again.`;
    log.warn(problem, { channelId: this.channelId });
    this.sayProgress(`-# ⚠️ ${problem} ${adviceFor(this.at, this.compactAt)}`);
  }

  private finishTurn(event: { error?: string; usage?: TurnUsage }): void {
    const subagents = this.subagentReport();
    const ranOn = { turnModels: this.turnModels, earlierModels: this.earlierModels, summaries: this.summaries };
    const lastText = this.turnText.at(-1);
    this.endTurn({ how: this.interruptedBy ?? (event.error ? "error" : "done"), usage: event.usage });
    threadEvents.emit("answered", {
      channelId: this.channelId,
      reply: lastText ?? "",
      ...(event.error ? { error: event.error } : {}),
      ...(this.interruptedBy ? { stopped: true as const } : {}),
    });
    this.interruptedBy = undefined;
    // One that came too late for this turn is still to be answered.
    this.pendingReplay = this.saysWhatItSaw ? this.pendingReplay.filter(({ id }) => !this.seen.has(id)) : [];
    // A refused request can arrive as a reply as well. Once is enough.
    if (event.error && (this.isQuiet || event.error.trim() !== lastText)) this.sayProblem(`⚠️ Turn ended with an error: ${event.error.slice(0, 500)}`);
    if (event.error) this.noteFailing();
    // Before the footer, which counts with it. After a change of model in the turn, Codex still reports the window of the one before.
    if (event.usage?.window && this.at && ranOn.earlierModels.length === 0) noteWindow(this.at, event.usage.window);
    const footer = foldSubagentReport(event.usage ? this.formatUsage(event.usage, ranOn) : null, subagents);
    if (footer) this.say(footer);
    void this.outbound.flush();
    this.keepTotals(event);
    // Before it begins with a message that came too late for this turn.
    if (this.moving) this.endAgent();
  }

  /** So that whoever changes to this model again has it tried out first. */
  private noteFailing(): void {
    const { at, provider, local } = this;
    if (at?.model) noteFailing({ provider, local, model: at.model });
  }

  /** What is kept of a turn: what it cost, how full the conversation is, and that the agent has caught up. */
  private keepTotals({ error, usage }: { error?: string; usage?: TurnUsage }): void {
    const totalUsd = usage?.totalCostUsd ?? 0;
    const turnCost = computeTurnCost(totalUsd, this.lastCostUsd);
    if (totalUsd > 0) this.lastCostUsd = totalUsd;
    // Not after /clear, which has just dropped it.
    if (!this.sdkSessionId || loadSdkSessionId(this.channelId) !== this.sdkSessionId) return;
    try {
      keepTurn(this.place(), {
        worked: !error,
        totalUsd,
        billedUsd: this.local || this.onPlan ? undefined : turnCost,
        contextTokens: usage?.contextTokens,
      });
    } catch (err) {
      log.warn("Could not keep what the turn used", { channelId: this.channelId, error: String(err) });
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
    this.board = { handle: this.openStatus(renderBoard(view)), taskIds };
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

  /** Stop one running subagent. */
  async stopSubagent(taskId: string): Promise<SdkSubagentStopResult> {
    const task = findTask(this.tasks, taskId);
    const agent = this.agent;
    if (!task || (task.status !== "running" && task.status !== "needs_you")) return "not_running";
    if (this.closed || !agent) return "not_running";
    try {
      await agent.stopSubagent(taskId);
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
   * What is stored is what the channel saw — relayed text, not tool detail —
   * with the turn's usage and what it ran on. A turn that only used tools still
   * gets a row with empty content, so its tokens are counted; the history tools
   * leave such rows out.
   */
  private logTurn(usage?: TokenUsage): void {
    const text = this.turnText.join("\n\n").trim();
    this.turnText = [];
    if (!this.logSessionId || (!text && !usage)) return;

    try {
      addMessage({
        sessionId: this.logSessionId,
        role: "assistant",
        content: text,
        ...(usage ? { usage } : {}),
      });
    } catch (err) {
      console.error(
        `[sdk] failed to log turn for ${this.channelId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  private metricsOf(usage: TurnUsage): TokenUsage {
    const { activeModel, turnModels, earlierModels, provider, local, tuning, forkedFrom, lastCostUsd } = this;
    return turnMetrics(usage, { activeModel, turnModels, earlierModels, provider, local, tuning, forkedFrom, costBefore: lastCostUsd });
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
   * The `-# 📊` line at the end of a turn. The provider's cost is a running total,
   * so the one shown is the difference to the previous turn's.
   */
  private formatUsage(
    usage: TurnUsage,
    { summaries, ...ranOn }: { turnModels: readonly string[]; earlierModels: readonly string[]; summaries: number },
  ): string | null {
    const read = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    if (read + usage.outputTokens === 0) return null;

    const turnCost = computeTurnCost(usage.totalCostUsd ?? 0, this.lastCostUsd);

    const { model, failoverFrom } = decideTurnModel({
      activeModel: this.activeModel,
      ...ranOn,
      usageModel: usage.model ?? null,
    });
    if (failoverFrom) console.log(`[sdk] ${this.channelId} turn ran on ${model}, started on ${failoverFrom}`);
    const failover = failoverFrom ? ` (failover from ${shortModelName(failoverFrom)})` : "";
    const cached = usage.cacheReadTokens > 0 ? ` (${fmtTokens(usage.cacheReadTokens)} cached)` : "";
    const parts = [
      `${plainModelId(model)}${failover}`,
      `${fmtTokens(read)} in${cached} / ${fmtTokens(usage.outputTokens)} out`,
      ...this.spent(usage.totalCostUsd === undefined ? undefined : turnCost),
      ...(usage.durationMs > 0 ? [fmtDuration(usage.durationMs)] : []),
      ...(usage.contextTokens && this.at ? [contextUse(usage.contextTokens, this.at, this.compactAt, usage.window)] : []),
      ...(summaries > 0 ? [`summarised ${summaries}×`] : []),
    ];
    const footer = `-# 📊 ${parts.join(" · ")}`;
    if (!this.local && !this.onPlan && SDK_TURN_MAX_COST_USD > 0 && turnCost > SDK_TURN_MAX_COST_USD) {
      return `${footer}\n-# 💸 that turn cost $${turnCost.toFixed(4)}, over the $${SDK_TURN_MAX_COST_USD.toFixed(2)} soft cap`;
    }
    return footer;
  }

  /** What the turn used up: money, a share of a subscription, or nothing we were told. */
  private spent(turnCost: number | undefined): string[] {
    if (this.local) return [serverCost(this.local.name)];
    if (this.onPlan) return [formatPlanUsage(latestPlanUsage(this.provider.id))];
    return turnCost === undefined ? [] : [`$${turnCost.toFixed(4)}`];
  }

  /** Relay one tool call: one live status line per stretch of tool work. */
  private relayToolUse(tool: ToolUse): void {
    if (!this.activity) {
      const tracker = new ActivityTracker();
      tracker.record(tool.name, tool.input);
      this.activity = {
        tracker,
        handle: this.openStatus(statusPayload(tracker.renderLive())),
      };
      return;
    }
    this.activity.tracker.record(tool.name, tool.input);
    this.activity.handle.update(statusPayload(this.activity.tracker.renderLive()));
  }

  /** Collapse the live status line into its one-line summary. */
  private closeActivity(): void {
    const activity = this.activity;
    if (!activity) return;
    this.activity = null;
    void activity.handle.finalize(statusPayload(activity.tracker.renderSummary()));
  }

  /** Did somebody give this place a profile, another one or none, or change it, since the agent began? */
  get hasOldProfile(): boolean {
    return this.profileThen !== undefined && this.profileThen !== versionOf(this.profile);
  }

  /**
   * Is this place in another context than when its agent began, and can the agent be ended for that? The tools
   * go by the new one already, but not what the agent was told. What it was given and has not done, it does first.
   */
  get hasOldContext(): boolean {
    return this.contextThen !== undefined && this.contextThen !== contextVersion(this.spot) && this.isWaiting;
  }

  /** Has the config something else to say about its model server by now, such as a new limit, level or key? It was started with the old. */
  get hasOldServer(): boolean {
    return this.local !== undefined && this.isWaiting && !isUpToDate(this.local);
  }

  /** Was a key given or taken away since its agent began? Servers of the config read theirs only when they start. */
  get hasOldKeys(): boolean {
    return this.keysThen !== undefined && this.isWaiting && this.keysThen !== keysVersion();
  }

  /** Gives its agent the keys it may have by now, where that works while it runs. Never throws. */
  async giveKeys(): Promise<void> {
    if (this.keysThen === undefined || !this.agent?.giveKeys) return;
    const keys = Object.fromEntries(Object.entries(keysForAgents()).filter((one): one is [string, string] => one[1] !== undefined));
    await this.agent.giveKeys(keys).catch((err: unknown) => log.warn(`The agent in ${this.channelId} has the new key only after its next start: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Nothing is cut off, and nothing gets lost, when it ends now. */
  private get isWaiting(): boolean {
    return !this.isWorking && !this.moving && this.queue.length + this.pendingReplay.length === 0;
  }

  /** For one that follows: who it is talking to, and the model that was picked for this conversation. */
  followOn(before: SdkSession): void {
    this.lastUserId = before.lastUserId;
    this.modelOverride = before.modelOverride;
  }

  /** What was asked before is not handed on: it may be half done, or from somebody who may no longer write here. */
  endWithOldProfile(): void {
    if (this.turnActive) this.sayProblem("-# 🔁 The profile of this place has changed, so I stopped what I was doing. Please say it again if you still need it.");
    void this.stop("its profile has changed", { by: "error" });
  }

  private get profile(): Profile | undefined {
    return profileAt(this.channelId, this.parentId);
  }

  /** Where people read along who are no users of the bot, it shows what the agent says and nothing of its own. */
  private get isQuiet(): boolean {
    const { profile } = this;
    return profile !== undefined && isQuiet(profile);
  }

  /** Relay a line to the channel promptly, behind the shared send queue. */
  private say(text: string): void {
    if (this.isQuiet && isStatusLine(text)) return;
    this.outbound.push(text);
  }

  /** Something went wrong. Strangers are only told that it did; the reason is in the log. */
  private sayProblem(text: string): void {
    const { profile } = this;
    if (!profile || !isQuiet(profile)) return this.say(text);
    log.error("No answer in a place with a profile", text, { channelId: this.channelId, profile: profile.name });
    this.outbound.push(profile.notices.error);
  }

  private openStatus(payload: unknown): EditableHandle {
    return this.isQuiet ? UNSEEN : this.outbound.pushEditable(payload as never);
  }

  /** Whose words the agent is working on, when they are one person's. */
  private speaker = (): { id: string; role: Role } | undefined => {
    const [first, ...others] = new Set(this.pendingReplay.map(({ from }) => (from.kind === "person" ? from.id : undefined)));
    return first === undefined || others.length > 0 ? undefined : { id: first, role: roleOf(first) };
  };

  /** Relay a tool-progress line — merged with its neighbours, then sent. */
  private sayProgress(text: string): void {
    if (this.isQuiet && isStatusLine(text)) return;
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
  // Whoever a new profile lets in must never reach the agent from before it. Not even for one
  // message: it goes on with the work of somebody else, and with all it could do.
  if (session && !session.isClosed && session.hasOldProfile) session.endWithOldProfile();
  const before = session && !session.isClosed && (session.hasOldContext || session.hasOldServer || session.hasOldKeys) ? session : undefined;
  if (before) void before.stop(before.hasOldContext ? "its context has changed" : before.hasOldServer ? "its model server has changed" : "its keys have changed");
  if (!session || session.isClosed) {
    session = new SdkSession(target);
    if (before) session.followOn(before);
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

/** True when a session runs here whose model is settled, so that nobody has to pick one for the next message. */
export function hasSdkModel(channelId: string): boolean {
  return sessions.get(channelId)?.hasModel === true;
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
  /** The model server it runs on instead of the provider's own connection. */
  server?: string;
  destination?: Destination;
  /** Started as a scheduled job, see `StartOptions.scheduled`. */
  scheduled: boolean;
  /** When its conversation is summarised. A new setting can still wait for its next start. */
  compactAt: CompactAt;
}

/** Live sessions with the model each is actually running. */
export function activeSdkSessions(): SdkLiveSession[] {
  const out: SdkLiveSession[] = [];
  for (const [channelId, session] of sessions) {
    if (session.isClosed) continue;
    out.push({
      channelId,
      parentId: session.parentId,
      model: session.model,
      server: session.server,
      destination: session.destination,
      scheduled: session.isScheduled,
      compactAt: session.compactAt,
    });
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
  // All at once: each turn takes a moment to end.
  const interrupted = await Promise.all(
    sdkSessionChannelIdsUnder(channelId).map(async (id) => ({ channelId: id, result: await interruptSdkSession(id) })),
  );
  return interrupted.flatMap(({ channelId: id, result }) => (result ? [{ channelId: id, result }] : []));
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

/** Bring every live session in line with `/cache`, `/effort` and `/autocompact`. */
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

/** After a change in the key box. Agents that cannot take one while they run start again before their next message. */
export async function applySdkKeys(): Promise<void> {
  await Promise.all([...sessions.values()].map((session) => session.giveKeys()));
}

/**
 * Bring a channel's session in line with the model it was set to, or give it
 * `chosen`. "anew" when none is running, or it had to be closed for that. Throws when
 * the agent refuses the model.
 */
export async function applySdkModel(channelId: string, chosen?: string): Promise<ModelSwitch> {
  const session = sessions.get(channelId);
  if (!session) return "anew";
  const outcome = await session.applyModel(chosen);
  if (outcome === "anew") {
    // This one, not one that a message started meanwhile: that has the new model already.
    await session.stop("closed for another model");
    removeSession(channelId, session);
  }
  return outcome;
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
  forgetConversations(channelId);
  forgetWorkDir(channelId);
  // They are copies of what is being forgotten.
  await forgetSideRunsUnder(channelId);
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
      const wasStored = hasConversation(getChannelConfig(id)?.settings);
      return { wasStored, wasRunning: await resetSdkSession(id) };
    }),
  );
  return {
    stopped: reset.filter((r) => r.wasRunning).length,
    idle: reset.filter((r) => r.wasStored && !r.wasRunning).length,
  };
}

/** Stop every SDK session, and the side questions too. Returns how many sessions were stopped. */
export async function stopAllSdkSessions(): Promise<number> {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all([...all.map((s) => s.stop("stopped (shutdown/stop-all)")), stopAllSideRuns()]);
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
          {
            by: "limit",
            // Where the bot only answers mentions, or nobody, it says nothing unprompted, this included.
            ...(answersIn(session.spot)
              ? {}
              : { notice: `-# 💤 SDK session closed after ${idleMinutes}m idle — the next message resumes it` }),
          },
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
// (`exited with code 143`). A session in a channel's project folder is known by
// the mark on its command line instead. The decision lives in orphan-sweep.ts so it can be
// tested without /proc; this function only applies it.
// ---------------------------------------------------------------------------

/** Time an orphan gets to end on SIGTERM before SIGKILL. */
const ORPHAN_GRACE_MS = 5_000;

/**
 * SIGKILL the orphans that ignored SIGTERM. A pid may belong to someone else by
 * now, so the command line has to be the same. The parent need not be: a shell
 * that ended leaves its command with a new one.
 */
function killStubbornOrphans(swept: SweepTarget[], openSource: () => ProcSource | null): void {
  let source: ProcSource | null;
  try {
    source = openSource();
  } catch (err) {
    console.warn(`[sdk] could not check whether swept processes have ended: ${err instanceof Error ? err.message : err}`);
    return;
  }
  for (const { pid, cmdline } of swept) {
    if (source?.read(pid)?.cmdline !== cmdline) continue;
    try {
      process.kill(pid, "SIGKILL");
      console.log(`[sdk] killed orphan SDK process ${pid}, which ignored SIGTERM: ${cmdline.slice(0, 120)}`);
    } catch {
      // ended just now
    }
  }
}

/**
 * Kill leftover SDK child processes from a previous run. Processes that belong
 * to another live bot instance are left alone.
 */
export function sweepOrphanSdkProcesses(openSource = systemProcSource, graceMs = ORPHAN_GRACE_MS): number {
  let plan: SweepPlan;
  try {
    const source = openSource();
    if (!source) return 0;
    plan = findOrphans(source, {
      // The path the system reports for a process: symlinks resolved, and on
      // macOS the letter case as it is on disk.
      workspaceDir: realpathSync.native(SDK_WORKSPACE_DIR),
      selfPid: process.pid,
      mark: workspaceMark(SDK_WORKSPACE_DIR),
    });
  } catch (err) {
    console.warn(
      `[sdk] boot sweep skipped, commands of an earlier run may still be running: ${err instanceof Error ? err.message : err}`,
    );
    return 0;
  }

  if (plan.kept.length > 0) {
    // Not an error, but never silent: it means two bot instances are running.
    const owners = [...new Set(plan.kept.map((k) => k.ownerPid))].join(", ");
    console.warn(
      `[sdk] boot sweep left ${plan.kept.length} SDK process(es) alone — they belong to a live bot instance (pid ${owners}); another instance is already running`,
    );
  }

  const swept: SweepTarget[] = [];
  for (const target of plan.sweep) {
    try {
      process.kill(target.pid, "SIGTERM");
      swept.push(target);
      console.log(`[sdk] swept orphan SDK process ${target.pid}: ${target.cmdline.slice(0, 120)}`);
    } catch {
      // already gone
    }
  }
  if (swept.length > 0) setTimeout(() => killStubbornOrphans(swept, openSource), graceMs).unref();

  return swept.length;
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
    goingDown(); // before the sessions end, so that they leave their messages for the next start
    void stopAllSdkSessions();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("beforeExit", shutdown);
}
