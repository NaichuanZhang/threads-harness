// ---------------------------------------------------------------------------
// Side questions: `. btw`, `/btw`, and replies to their answers
//
// One is asked in a thread or DM while the session there goes on with its work. A
// copy of the conversation answers it, as a reply to the question, and the session
// never hears of it. Each has a conversation of its own (db/side-sessions.ts), so a
// reply to any of its messages goes on with that one, also after a restart.
//
// Its agent runs next to the session's, in the same folder and with the same setup
// (agent-setup.ts). It is ended soon after the answer.
//
// No import from session.ts, which stops the ones asked in its channel.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { cancelQuestionsFor } from "../agent/questions.js";
import { closeBrowserFor } from "../browser/manager.js";
import { addMessage } from "../db/index.js";
import {
  addSideMessage,
  forgetSideSession,
  forgetSideSessionsUnder,
  saveSideSession,
  type SideSession,
} from "../db/side-sessions.js";
import { forgetWaiting, markNotStarted, markStarted } from "../db/waiting.js";
import { createLogger } from "../logging/logger.js";
import { getProvider } from "../providers/registry.js";
import { ConversationGoneError, type AgentEvent, type AgentMessage, type AgentProvider, type AgentSession, type TurnUsage } from "../providers/types.js";
import { isRestarting } from "../restart.js";
import { mayUse, refusalNote, roleOf, type Role } from "../shared/access.js";
import { profileAt } from "../shared/config.js";
import { splitMessage } from "../shared/discord-utils.js";
import { getModelServer, hideAddress, type ModelServer } from "../shared/local-model.js";
import { isQuiet } from "../shared/profiles.js";
import { contextVersion } from "./context.js";
import { versionOf } from "./profile-setup.js";
import { HeldKeys } from "../keys/held.js";
import { seatDir, setUpAgent } from "./agent-setup.js";
import { frameSideQuestion, type SideSource } from "./btw-source.js";
import { editPayload, sendPayloadTo, type SdkChannelTarget } from "./channel-target.js";
import { threadEvents } from "../shared/thread-events.js";
import { keepSideCost } from "./conversation-store.js";
import { turnTimeoutMs } from "./env.js";
import { dropFileEdits, noteFileEdits } from "./file-edits.js";
import { rememberPlanUsage } from "./plan-usage.js";
import { SdkRelayQueue } from "./relay-queue.js";
import { asSaidWithProfile } from "./speaker.js";
import { ensureSdkSessionDir } from "./session-dirs.js";
import { figuresOf, isBilled, turnMetrics } from "./turn-metrics.js";
import type { SessionTuning } from "./tuning.js";
import { openWorkDir, withoutPaths, type WorkDir } from "./work-dir.js";

const log = createLogger("sdk");

/** How long its agent stays after an answer. A reply later than that starts it again. */
const IDLE_MS = 2 * 60_000;
/** Discord shows somebody as typing for ten seconds. */
const TYPING_MS = 8_000;
const MAX_ERROR_CHARS = 500;

export interface SideQuestion {
  text: string;
  userId: string;
  userName: string;
  /** The Discord message it is, which the answer replies to. */
  messageId?: string;
  /** Its row in db/waiting.ts. */
  waitingId?: string;
  /** The conversation row its answer is logged in. */
  logSessionId?: string;
}

/** What it asks about the session it is next to. */
export interface SideHooks {
  isBusy: (channelId: string) => boolean;
}

type Handed = AgentMessage & Pick<SideQuestion, "messageId" | "waitingId" | "userId">;

/** The key of its questions and its browser, which a session has under its channel. */
export const sideKey = (id: string): string => `btw:${id}`;

export const sideFailure = (reason: string): string => `-# ✗ btw failed: ${reason}`;

export class SideRun {
  private side: SideSession;
  /** Its copy of the conversation, until that holds the question: see keepCopy(). */
  private copyId: string | undefined;
  private readonly key: string;
  private readonly provider: AgentProvider;
  private local: ModelServer | undefined;
  private work: WorkDir | undefined;
  private tuning: SessionTuning = {};

  private queue: Handed[] = [];
  /** Handed over or about to be, and not answered. */
  private open = new Map<string, Handed>();
  private seen = new Set<string>();
  private saysWhatItSaw = false;
  private hasOutput = false;
  /** The message that what it says now is an answer to. */
  private replyTo: string | undefined;
  private lastUserId: string | undefined;
  private logSessionId: string | undefined;

  private turnActive = false;
  private turnText: string[] = [];
  private turnModels: string[] = [];
  /** It has posted something this turn. */
  private hasPosted = false;
  private activeModel: string | null = null;
  private instructions = "";

  /** The profile of the place when the agent began, as it was then. */
  private profileThen: string | undefined;
  /** The context it was in then. */
  private contextThen: string | undefined;
  /** What it has of the key box. Unset with a profile. */
  private keys: HeldKeys | undefined;
  private closed = false;
  private readonly abort = new AbortController();
  private wake: (() => void) | undefined;
  private loop: Promise<void> | undefined;
  private typing: ReturnType<typeof setInterval> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private readonly outbound: SdkRelayQueue;

  constructor(
    private target: SdkChannelTarget,
    side: SideSession,
    private readonly hooks: SideHooks,
    /** The conversation to copy. Without one it goes on with its own. */
    private readonly source: SideSource | undefined,
    /** The agent that had this conversation before, which has to be gone first. */
    private readonly before: Promise<void> | undefined,
  ) {
    this.side = side;
    this.key = sideKey(side.id);
    this.provider = getProvider(side.provider);
    this.outbound = new SdkRelayQueue({
      send: (text) => sendPayloadTo(this.target, text),
      sendPayload: (payload) => sendPayloadTo(this.target, payload),
      editPayload,
      onError: (error) => log.warn("Could not post for a side question", { channelId: side.channelId, error: String(error) }),
    });
  }

  get id(): string {
    return this.side.id;
  }

  private get isQuiet(): boolean {
    const profile = profileAt(this.side.channelId, this.side.parentId);
    return profile !== undefined && isQuiet(profile);
  }

  private profileNow = (): string => versionOf(profileAt(this.side.channelId, this.side.parentId));

  /** Has the profile of the place changed since the agent began? Then it can do what it no longer should. */
  get hasOldProfile(): boolean {
    return this.profileThen !== undefined && this.profileThen !== this.profileNow();
  }

  private contextNow = (): string => contextVersion({ channelId: this.side.channelId, parentId: this.side.parentId, guildId: this.target.guildId });

  /** The same for the context, where a running answer may end first. */
  get hasOldContext(): boolean {
    return this.contextThen !== undefined && !this.isAnswering && this.contextThen !== this.contextNow();
  }

  /** And for the keys. It is not given any while it runs. */
  get hasOldKeys(): boolean {
    return !this.isAnswering && this.keys?.isOld === true;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** It has not finished its answer. */
  get isAnswering(): boolean {
    return !this.closed && this.turnActive;
  }

  isUnder(channelId: string): boolean {
    return this.side.channelId === channelId || this.side.parentId === channelId;
  }

  /** Whose question it is working on, when all that is open is one person's. */
  private speaker = (): { id: string; role: Role } | undefined => {
    const [first, ...others] = new Set([...this.open.values()].map(({ userId }) => userId));
    return first === undefined || others.length > 0 ? undefined : { id: first, role: roleOf(first) };
  };

  setTarget(target: SdkChannelTarget): void {
    this.target = target;
  }

  /** Ask it something, also while it is still answering. */
  submit(question: SideQuestion): void {
    const { text, userId, userName, messageId, waitingId } = question;
    if (this.side.server === null && !mayUse(userId, this.provider)) {
      this.say(`-# ${refusalNote(this.provider)}`);
      if (waitingId) forgetWaiting([waitingId]);
      return;
    }
    const isFirst = this.source !== undefined && this.loop === undefined;
    const from = { kind: "person", id: userId } as const;
    const said = profileAt(this.side.channelId, this.side.parentId) ? asSaidWithProfile({ text, userName, from }) : `[${userName}]: ${text}`;
    const handed: Handed = {
      id: randomUUID(),
      text: isFirst ? frameSideQuestion(said, this.hooks.isBusy(this.side.channelId)) : said,
      messageId,
      waitingId,
      userId,
    };
    this.queue = [...this.queue, handed];
    this.open.set(handed.id, handed);
    if (messageId) addSideMessage(messageId, this.id);
    if (!this.turnActive) this.replyTo = messageId ?? this.replyTo;
    this.lastUserId = userId;
    this.logSessionId = question.logSessionId ?? this.logSessionId;
    this.beginTurn();
    this.wakeAgent();
    this.loop ??= this.run();
  }

  /** End it. What it was asked stays unanswered, and a reply can still go on with it. */
  async stop(): Promise<void> {
    this.close();
    await this.loop;
    await this.outbound.close(); // it may never have been asked anything
  }

  // -------------------------------------------------------------------------
  // Its agent
  // -------------------------------------------------------------------------

  private async run(): Promise<void> {
    try {
      await this.before;
      const agent = await this.start();
      if (!agent) return;
      for await (const event of agent) {
        if (this.closed) break;
        this.handle(this.withoutAddress(event));
      }
      if (this.isAnswering) this.fail("it ended before it had answered");
    } catch (err) {
      if (this.closed) return;
      this.failWith(err);
    } finally {
      this.close();
      this.logTurn();
      await closeBrowserFor(this.key, "the side question is over").catch(() => false);
      await this.outbound.close();
      if (runs.get(this.id) === this) runs.delete(this.id);
    }
  }

  /** What this comes to, or undefined once it is ended: whoever ends it does not wait for git or a copy. */
  private unlessEnded<T>(result: Promise<T>): Promise<T | undefined> {
    const { signal } = this.abort;
    return Promise.race([
      result,
      new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
    ]);
  }

  /** Undefined when it was ended meanwhile. */
  private async start(): Promise<AgentSession | undefined> {
    const { channelId, parentId, server, model } = this.side;
    if (this.closed) return undefined;
    this.local = server === null ? undefined : getModelServer(server);
    ensureSdkSessionDir(channelId, parentId);
    this.work = (await this.unlessEnded(openWorkDir({ channelId, parentId }, () => !this.closed)))?.work;
    const { provider, local, work, target } = this;
    const seat = { channelId, parentId, target, provider, local, work, model: model ?? "" };

    if (this.source && !this.closed) {
      const sdkSessionId = await this.unlessEnded(provider.fork(this.source.sdkSessionId, seatDir(seat), local));
      this.copyId = sdkSessionId;
    }
    const resume = this.side.sdkSessionId ?? this.copyId;
    if (this.closed || resume === undefined) return undefined;

    this.profileThen = this.profileNow();
    this.contextThen = this.contextNow();
    this.keys = profileAt(this.side.channelId, this.side.parentId) ? undefined : new HeldKeys();
    const { instructionsHash, options } = setUpAgent(seat, {
      isBusy: this.hooks.isBusy,
      getUserId: () => this.lastUserId,
      getSpeaker: this.speaker,
      openEditable: (payload) => this.outbound.pushEditable(payload),
      submitChat: (text, userId, userName) => this.submit({ text, userId, userName }),
      hasKey: (name) => this.keys?.has(name) === true,
      side: { key: this.key, onPosted: (messageId) => this.notePosted(messageId) },
    });
    this.instructions = instructionsHash;
    this.tuning = options.tuning;
    return provider.start({
      ...options,
      messages: this.messages(),
      abort: this.abort,
      resume,
      newInstructions: this.side.instructionsHash !== instructionsHash,
      scheduled: false,
    });
  }

  private async *messages(): AsyncGenerator<AgentMessage> {
    while (!this.closed) {
      const [next, ...others] = this.queue;
      if (!next) {
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      this.queue = others;
      // Before it is out of our hands: after a crash the agent can go on for a while.
      if (next.waitingId) markStarted(next.waitingId, this.side.channelId);
      yield { id: next.id, text: next.text };
    }
  }

  private wakeAgent(): void {
    this.wake?.();
    this.wake = undefined;
  }

  private handle(event: AgentEvent): void {
    const { channelId, parentId } = this.side;
    // Something it started in the background is still at work.
    if (!this.turnActive) this.endAfter(IDLE_MS);
    switch (event.type) {
      case "ready":
        this.activeModel = event.model;
        if (event.sessionId) this.copyId = event.sessionId;
        this.keep({
          ...(this.side.sdkSessionId !== null && event.sessionId ? { sdkSessionId: event.sessionId } : {}),
          ...(event.missedInstructions ? {} : { instructionsHash: this.instructions }),
        });
        return;
      case "model":
        this.turnModels = [...this.turnModels, event.model];
        return;
      case "text": {
        const text = event.text.trim();
        if (!text || (event.isError && this.isQuiet)) return;
        this.keepCopy();
        this.hasOutput = true;
        this.turnText = [...this.turnText, text];
        this.say(text);
        return;
      }
      case "tool":
        this.keepCopy();
        this.hasOutput = true;
        noteFileEdits(event, { channelId, parentId, guildId: this.target.guildId, cwd: seatDir({ channelId, parentId, work: this.work }), work: this.work });
        return;
      case "tool-failed":
        dropFileEdits(channelId, event.id);
        return;
      case "plan-usage":
        rememberPlanUsage(this.provider.id, event.usage);
        return;
      case "key-refused":
        this.fail(event.problem);
        this.close(); // it would go on trying for minutes, and a reply starts it again
        return;
      case "taken":
        this.take(event.messages);
        return;
      case "turn-end":
        this.finishTurn(event);
        return;
      case "answered":
        this.release(event.messages);
        return;
      case "subagent":
      case "compacted":
      case "activity":
        return;
    }
  }

  /**
   * A reply can go on with the copy from here on. Not sooner: only the question says that
   * it is one. Without it, the copy would take the next message as a word to go on with
   * the original's work.
   */
  private keepCopy(): void {
    if (this.side.sdkSessionId === null && this.copyId) this.keep({ sdkSessionId: this.copyId });
  }

  /** What it says from here on answers these. */
  private take(messages: string[]): void {
    this.keepCopy();
    this.saysWhatItSaw = true;
    for (const id of messages) this.seen.add(id);
    const latest = messages.flatMap((id) => this.open.get(id)?.messageId ?? []).at(-1);
    if (latest) this.replyTo = latest;
    // It came too late for the turn before.
    if (!this.turnActive) this.beginTurn();
  }

  private finishTurn({ error, usage }: { error?: string; usage?: TurnUsage }): void {
    // A refused request can arrive as a reply as well. Once is enough.
    if (error && (this.isQuiet || error.trim() !== this.turnText.at(-1))) this.fail(error);
    else if (!error && !this.hasPosted) this.say("-# btw ended without an answer");
    this.logTurn(usage);
    this.hasPosted = false;
    this.hasOutput = false;
    const isBehind = this.saysWhatItSaw && [...this.open.keys()].some((id) => !this.seen.has(id));
    if (!isBehind) this.endTurn();
  }

  private beginTurn(): void {
    this.turnActive = true;
    const limit = turnTimeoutMs();
    this.endAfter(limit, () => this.fail(`it took longer than ${Math.round(limit / 60_000)}m`));
    if (this.typing || !this.target.sendTyping) return;
    const type = () => void this.target.sendTyping?.().catch(() => {});
    type();
    this.typing = setInterval(type, TYPING_MS);
    this.typing.unref?.();
  }

  private endTurn(): void {
    this.turnActive = false;
    clearInterval(this.typing);
    this.typing = undefined;
    this.endAfter(IDLE_MS); // it stays a little, for a reply
  }

  /** End it after this long, instead of what was set before. Never, with 0. */
  private endAfter(ms: number, before: () => void = () => {}): void {
    clearTimeout(this.deadline);
    if (this.closed || !(ms > 0)) return;
    this.deadline = setTimeout(() => {
      before();
      this.close();
    }, ms);
    this.deadline.unref?.();
  }

  /** Nothing more is said or taken in. Its conversation stays. */
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.turnActive = false;
    clearTimeout(this.deadline);
    clearInterval(this.typing);
    this.leaveOpen();
    cancelQuestionsFor(this.key);
    this.abort.abort();
    this.wakeAgent();
  }

  // -------------------------------------------------------------------------
  // What was asked and is not answered
  // -------------------------------------------------------------------------

  private takeOut(ids: Iterable<string>): string[] {
    return [...ids].flatMap((id) => {
      const waitingId = this.open.get(id)?.waitingId;
      this.open.delete(id);
      this.seen.delete(id);
      return waitingId ?? [];
    });
  }

  private release(ids: string[]): void {
    const rows = this.takeOut(ids);
    // Once Discord has the answer, not before.
    void this.outbound.flush().then(() => forgetWaiting(rows));
    // One that arrived as the turn ended can be answered without a turn of its own.
    if (this.turnActive && this.open.size === 0) this.endTurn();
  }

  /** When the whole bot ends, the next start sees to these. One that nothing was done about can be asked again. */
  private leaveOpen(): void {
    const ids = [...this.open.keys()];
    if (!isRestarting()) return forgetWaiting(this.takeOut(ids));
    markNotStarted(this.takeOut(ids.filter((id) => !this.hasOutput || (this.saysWhatItSaw && !this.seen.has(id)))));
    this.takeOut(ids);
  }

  // -------------------------------------------------------------------------
  // To Discord and the database
  // -------------------------------------------------------------------------

  /** Post it as a reply. Only the first part of a long one notifies. */
  private say(text: string): void {
    this.hasPosted = true;
    const { replyTo } = this;
    for (const [index, content] of splitMessage(text).entries()) {
      const payload = {
        content,
        ...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
        allowedMentions: { parse: ["users"], repliedUser: index === 0 },
      };
      this.outbound
        .enqueuePayload(payload)
        .then((sent) => {
          const id = (sent as { id?: unknown } | null)?.id;
          if (typeof id === "string") addSideMessage(id, this.id);
        })
        .catch((err) => log.error("Could not keep which side question a message is from", err, { channelId: this.side.channelId }));
    }
  }

  private notePosted(messageId: string): void {
    this.hasPosted = true;
    addSideMessage(messageId, this.id);
  }

  private fail(reason: string): void {
    const profile = profileAt(this.side.channelId, this.side.parentId);
    if (profile && isQuiet(profile)) {
      log.error("No answer on the side in a place with a profile", reason, { channelId: this.side.channelId, profile: profile.name });
      this.say(profile.notices.error);
    } else this.say(sideFailure(reason.slice(0, MAX_ERROR_CHARS)));
  }

  private failWith(err: unknown): void {
    const logged = this.local ? this.withoutAddress(String((err as Error)?.stack ?? err)) : err;
    log.error("Side question failed", logged, { channelId: this.side.channelId });
    if (err instanceof ConversationGoneError) {
      this.fail("its conversation is gone. Ask it again with `. btw`");
      forgetSideSession(this.id);
      return;
    }
    // Its agent can end by itself once it has answered. A reply starts it again.
    if (this.turnActive) this.fail(withoutPaths(this.withoutAddress(err instanceof Error ? err.message : String(err))));
  }

  private withoutAddress<T>(said: T): T {
    return this.local ? hideAddress(said, this.local) : said;
  }

  /** Not once it is closed: a /clear has just removed the row. */
  private keep(change: Partial<SideSession>): void {
    if (this.closed) return;
    this.side = { ...this.side, ...change };
    saveSideSession(this.side);
  }

  /** One row per turn, as a session writes them, marked as not part of the thread's conversation. */
  private logTurn(usage?: TurnUsage): void {
    const content = this.turnText.join("\n\n");
    const { provider, local, tuning, activeModel, turnModels, side } = this;
    this.turnText = [];
    this.turnModels = [];
    if (!content && !usage) return;
    try {
      const metrics = usage && turnMetrics(usage, { activeModel, turnModels, provider, local, tuning, costBefore: side.costUsd });
      if (this.logSessionId) {
        addMessage({ sessionId: this.logSessionId, role: "assistant", content, sideSession: this.id, ...(metrics ? { usage: metrics } : {}) });
      }
      if (metrics) threadEvents.emit("used", { channelId: side.channelId, parentId: this.target.parentId, guildId: this.target.guildId, figures: figuresOf(metrics) });
      if (this.closed) return;
      if (usage?.totalCostUsd) this.keep({ costUsd: usage.totalCostUsd });
      if (metrics?.costUsd && isBilled({ provider, local })) keepSideCost(side, metrics.costUsd);
    } catch (err) {
      log.error("Could not log a side question", err, { channelId: side.channelId });
    }
  }
}

// ---------------------------------------------------------------------------
// Those that run
// ---------------------------------------------------------------------------

const runs = new Map<string, SideRun>();

/** A new side question, about this conversation. */
export function newSideRun(target: SdkChannelTarget, source: SideSource, hooks: SideHooks): SideRun {
  const { sdkSessionId: _original, ...answersWith } = source;
  const side: SideSession = {
    ...answersWith,
    id: randomUUID(),
    channelId: target.id,
    parentId: target.parentId ?? null,
    sdkSessionId: null,
    costUsd: 0,
  };
  saveSideSession(side);
  const run = new SideRun(target, side, hooks, source, undefined);
  runs.set(run.id, run);
  return run;
}

/** The one that has this conversation, started again when it has ended. Undefined when it ended before it had read the question. */
export function sideRunOf(target: SdkChannelTarget, side: SideSession, hooks: SideHooks): SideRun | undefined {
  const running = runs.get(side.id);
  if (running && !running.isClosed && !running.hasOldProfile && !running.hasOldContext && !running.hasOldKeys) {
    running.setTarget(target);
    return running;
  }
  if (side.sdkSessionId === null) return undefined;
  const run = new SideRun(target, side, hooks, undefined, running?.stop());
  runs.set(run.id, run);
  return run;
}

export const isSideAnswering = (id: string): boolean => runs.get(id)?.isAnswering === true;

/** How many are being answered in a channel, thread or DM and the threads below it. Everywhere without one. */
export function answeringCount(channelId?: string): number {
  return [...runs.values()].filter((run) => run.isAnswering && (channelId === undefined || run.isUnder(channelId))).length;
}

/** End those of a channel, thread or DM, and of the threads below it. Returns how many were still answering. */
export async function stopSideRunsUnder(channelId: string): Promise<number> {
  return stopAll([...runs.values()].filter((run) => run.isUnder(channelId)));
}

export async function stopAllSideRuns(): Promise<number> {
  return stopAll([...runs.values()]);
}

async function stopAll(ending: SideRun[]): Promise<number> {
  const answering = ending.filter((run) => run.isAnswering).length;
  await Promise.all(ending.map((run) => run.stop()));
  return answering;
}

/** As if they had never been asked: a reply to one of their messages is for the session there. */
export async function forgetSideRunsUnder(channelId: string): Promise<void> {
  const stopping = stopSideRunsUnder(channelId);
  // Before the wait, so that a reply that arrives meanwhile does not find them.
  forgetSideSessionsUnder(channelId);
  await stopping;
}
