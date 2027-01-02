// ---------------------------------------------------------------------------
// Pending agent → user questions (ask_user tool)
//
// The agent can ask the user a question with a real Discord UI (embed +
// buttons / select menu) and block its turn until the user answers, the
// question times out, or the user replies with free text in the channel.
//
// Live waiters are kept in memory (a blocked agent turn cannot survive a
// restart anyway). The DB table is the audit trail: every question, its
// options, and the final answer/status.
// ---------------------------------------------------------------------------

import { threadEvents, type HowItSettled } from "../shared/thread-events.js";
import { randomUUID } from "crypto";
import { getDb } from "../db/index.js";
import type { FormAnswer } from "./forms.js";

export const QUESTION_CUSTOM_ID_PREFIX = "q";

/** Hard cap on how long an agent turn may block waiting for an answer. */
export const MAX_WAIT_SECONDS = 300;
export const DEFAULT_WAIT_SECONDS = 120;

/** What the agent is told when nobody answers. Nothing else holds it back, so this must not read as a yes. */
export const noAnswerNote = (waitSeconds: number): string =>
  `No answer within ${waitSeconds}s, and that is not a yes. Do not keep waiting. ` +
  "When you asked for a go-ahead, leave that step undone, say what you are waiting for and end the turn. " +
  "Otherwise go on with the safe choice and say which one you took.";

/** Discord allows max 5 buttons per action row. Above that we use a select menu. */
export const MAX_BUTTON_OPTIONS = 5;
/** Discord allows max 25 options in a select menu. */
export const MAX_SELECT_OPTIONS = 25;

export type QuestionStatus =
  | "pending"
  | "answered"
  | "timeout"
  | "expired"
  | "cancelled";

export interface QuestionRow {
  id: string;
  channel_id: string;
  message_id: string | null;
  user_id: string | null;
  question: string;
  options_json: string | null;
  answer: string | null;
  answer_source: string | null;
  status: QuestionStatus;
  created_at: number;
  answered_at: number | null;
}

export interface CreateQuestionOptions {
  channelId: string;
  userId?: string | null;
  question: string;
  options?: string[];
}

/** For a question from a session that shares its channel with another one. */
export interface AskedAside {
  /** The card is there. */
  onPosted: (messageId: string) => void;
}

interface Waiter {
  id: string;
  channelId: string;
  /** The session that asked. `ask_user` can post in another channel than its own. */
  askedFrom: string;
  /** Only a reply to its card answers it: a plain message there is for somebody else. */
  byReply: boolean;
  /** The name of the key it asks for. Nothing that is written answers it: a key must not be in a chat. */
  forKey: string | undefined;
  userId: string | null;
  question: string;
  options: string[];
  resolve: (answer: AnswerResult | null) => void;
  /** Null until Discord has confirmed the card. */
  timer: NodeJS.Timeout | null;
}

export interface AnswerResult {
  answer: string;
  /** "button" | "select" | "message" | "form" */
  source: string;
  /** Field by field, when a form was sent in. */
  fields?: FormAnswer[];
}

/** Live waiters, keyed by question id. */
const waiters = new Map<string, Waiter>();

// ---------------------------------------------------------------------------
// customId encoding
// ---------------------------------------------------------------------------

/** Encode a component customId: `q:<questionId>:<optionIndex>`. */
export function encodeQuestionCustomId(
  questionId: string,
  optionIndex: number,
): string {
  return `${QUESTION_CUSTOM_ID_PREFIX}:${questionId}:${optionIndex}`;
}

/** Encode the select-menu customId (index comes from the chosen value). */
export function encodeQuestionSelectCustomId(questionId: string): string {
  return `${QUESTION_CUSTOM_ID_PREFIX}:${questionId}:select`;
}

export interface ParsedQuestionCustomId {
  questionId: string;
  /** Numeric option index for buttons, null for select menus. */
  optionIndex: number | null;
}

/** Parse a component customId produced by ask_user. Returns null if unrelated. */
export function parseQuestionCustomId(
  customId: string,
): ParsedQuestionCustomId | null {
  const parts = customId.split(":");
  if (parts.length !== 3 || parts[0] !== QUESTION_CUSTOM_ID_PREFIX) return null;
  const questionId = parts[1];
  if (!questionId) return null;
  if (parts[2] === "select") return { questionId, optionIndex: null };
  const idx = Number.parseInt(parts[2] as string, 10);
  if (!Number.isInteger(idx) || idx < 0) return null;
  return { questionId, optionIndex: idx };
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

export function createQuestion(opts: CreateQuestionOptions): QuestionRow {
  const id = randomUUID().replace(/-/g, "").slice(0, 16);
  const now = Date.now();
  const optionsJson = opts.options?.length ? JSON.stringify(opts.options) : null;
  getDb()
    .prepare(
      `INSERT INTO agent_questions
         (id, channel_id, message_id, user_id, question, options_json, answer, answer_source, status, created_at, answered_at)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, NULL, 'pending', ?, NULL)`,
    )
    .run(
      id,
      opts.channelId,
      opts.userId ?? null,
      opts.question,
      optionsJson,
      now,
    );
  return {
    id,
    channel_id: opts.channelId,
    message_id: null,
    user_id: opts.userId ?? null,
    question: opts.question,
    options_json: optionsJson,
    answer: null,
    answer_source: null,
    status: "pending",
    created_at: now,
    answered_at: null,
  };
}

function setQuestionMessageId(id: string, messageId: string): void {
  getDb()
    .prepare("UPDATE agent_questions SET message_id = ? WHERE id = ?")
    .run(messageId, id);
}

export function getQuestion(id: string): QuestionRow | undefined {
  return getDb()
    .prepare("SELECT * FROM agent_questions WHERE id = ?")
    .get(id) as QuestionRow | undefined;
}

function setQuestionStatus(
  id: string,
  status: QuestionStatus,
  answer?: string,
  source?: string,
): void {
  getDb()
    .prepare(
      `UPDATE agent_questions
          SET status = ?, answer = ?, answer_source = ?, answered_at = ?
        WHERE id = ?`,
    )
    .run(status, answer ?? null, source ?? null, Date.now(), id);
}

/**
 * Mark any still-pending questions as expired. Called at startup: their
 * in-memory waiters died with the previous process, so they can never be
 * answered into a live agent turn.
 */
export function expireStalePendingQuestions(): number {
  const result = getDb()
    .prepare(
      `UPDATE agent_questions
          SET status = 'expired', answered_at = ?
        WHERE status = 'pending'`,
    )
    .run(Date.now());
  return result.changes ?? 0;
}

/** An answer is part of a conversation, and is kept as long as one. */
export function pruneQuestions(olderThanMs: number): void {
  getDb().prepare("DELETE FROM agent_questions WHERE status <> 'pending' AND created_at < ?").run(Date.now() - olderThanMs);
}

// ---------------------------------------------------------------------------
// Waiting / resolving
// ---------------------------------------------------------------------------

/** From now on the question can be answered. Its time does not run yet. */
function listen(
  question: QuestionRow,
  askedFrom: string,
  how: Pick<Waiter, "byReply" | "forKey">,
): { waiter: Waiter; answer: Promise<AnswerResult | null> } {
  let resolve: Waiter["resolve"] = () => {};
  const answer = new Promise<AnswerResult | null>((settle) => (resolve = settle));
  const waiter: Waiter = {
    id: question.id,
    channelId: question.channel_id,
    askedFrom,
    ...how,
    userId: question.user_id,
    question: question.question,
    options: question.options_json ? (JSON.parse(question.options_json) as string[]) : [],
    resolve,
    timer: null,
  };
  waiters.set(question.id, waiter);
  return { waiter, answer };
}

/** The card is out: its time runs. */
function startTime(waiter: Waiter, waitSeconds: number): void {
  if (!waiters.has(waiter.id)) return; // answered or cancelled already
  const clamped = Math.max(1, Math.min(Math.round(waitSeconds), MAX_WAIT_SECONDS));
  waiter.timer = setTimeout(() => giveUp(waiter, "timeout"), clamped * 1000);
  // Don't hold the event loop open purely for a pending question.
  waiter.timer.unref?.();
  threadEvents.emit("asking", { channelId: waiter.askedFrom, askedIn: askedIn(waiter), question: waiter.question, options: waiter.options });
}

/** The channel, also for a side question, which goes by a key of its own. */
const askedIn = ({ askedFrom, channelId }: Waiter): string => (/^\d+$/.test(askedFrom) ? askedFrom : channelId);

/** Its time has run, so others have heard that it is asked. */
function noteSettled(waiter: Waiter, how: HowItSettled): void {
  if (!waiter.timer) return;
  clearTimeout(waiter.timer);
  threadEvents.emit("settled", { askedIn: askedIn(waiter), how });
}

/** Stop waiting, without an answer. */
function giveUp(waiter: Waiter, status: "timeout" | "cancelled"): void {
  if (!waiters.delete(waiter.id)) return;
  noteSettled(waiter, status);
  setQuestionStatus(waiter.id, status);
  waiter.resolve(null);
}

/**
 * Block until the question is answered or the timeout elapses, for one whose
 * card is there already. Resolves with the answer, or null on timeout.
 */
export function waitForAnswer(question: QuestionRow, waitSeconds: number): Promise<AnswerResult | null> {
  const { waiter, answer } = listen(question, question.channel_id, { byReply: false, forKey: undefined });
  startTime(waiter, waitSeconds);
  return answer;
}

/**
 * Post the question's card with `post` and wait for the answer. It listens
 * before the card is out: people can see and click it before Discord has
 * confirmed it to us, and that click must not be lost.
 */
export async function postAndWait<Card extends { id: string }>(
  question: QuestionRow,
  post: () => Promise<Card>,
  { waitSeconds, askedFrom, aside, forKey }: { waitSeconds: number; askedFrom: string; aside?: AskedAside; forKey?: string },
): Promise<{ card: Card; answer: AnswerResult | null }> {
  const { waiter, answer } = listen(question, askedFrom, { byReply: aside !== undefined, forKey });
  let card: Card;
  try {
    card = await post();
    setQuestionMessageId(question.id, card.id);
    aside?.onPosted(card.id);
  } catch (err) {
    giveUp(waiter, "cancelled");
    throw err;
  }
  startTime(waiter, waitSeconds);
  return { card, answer: await answer };
}

/**
 * Resolve a question with an answer. Returns the settled answer text, or null
 * if there was no live waiter (already answered, timed out, or lost to a
 * restart).
 */
export function resolveQuestion(
  id: string,
  answer: string,
  source: string,
  fields?: FormAnswer[],
): string | null {
  const waiter = waiters.get(id);
  if (!waiter) return null;
  waiters.delete(id);
  noteSettled(waiter, "answered");
  setQuestionStatus(id, "answered", answer, source);
  waiter.resolve({ answer, source, ...(fields ? { fields } : {}) });
  return answer;
}

/** Resolve a button/select interaction by option index, or by several when more than one may be picked. */
export function resolveQuestionByIndex(
  id: string,
  optionIndex: number | readonly number[],
  source: string,
): string | null {
  const waiter = waiters.get(id);
  if (!waiter) return null;
  const picked = [optionIndex].flat().map((index) => waiter.options[index]);
  if (picked.length === 0 || picked.includes(undefined as never)) return null;
  return resolveQuestion(id, picked.join(", "), source);
}

/** Options for a live question (empty array = free-text question). */
export function getLiveQuestionOptions(id: string): string[] | null {
  const waiter = waiters.get(id);
  return waiter ? waiter.options : null;
}

/**
 * Find a live (still-waiting) question in this channel that a plain user
 * message should answer. Only matches the user the question was addressed to
 * (or any user if the question had no target). `asker` when the message is for
 * that session alone, because it replies to it.
 */
export function findLiveQuestionForMessage(
  channelId: string,
  userId: string,
  asker?: string,
): { id: string; options: string[] } | null {
  for (const waiter of waiters.values()) {
    if (waiter.channelId !== channelId) continue;
    if (!waiter.timer || waiter.forKey) continue; // typed before the card was there
    if (asker === undefined ? waiter.byReply : waiter.askedFrom !== asker) continue;
    if (waiter.userId && waiter.userId !== userId) continue;
    return { id: waiter.id, options: waiter.options };
  }
  return null;
}

/** How a question for a key begins in the database, where nothing else says that it is one. */
export const KEY_QUESTION = "Needs the key ";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Is there a card here, a day old at most, that a key can still be given to? Also when no agent waits any more. */
export const isKeyAskedFor = (channelId: string): boolean =>
  getDb()
    .prepare("SELECT 1 FROM agent_questions WHERE channel_id = ? AND status IN ('pending', 'timeout', 'expired') AND created_at > ? AND question LIKE ? LIMIT 1")
    .get(channelId, Date.now() - DAY_MS, `${KEY_QUESTION}%`) !== undefined;

/** Somebody wrote a message instead. The agent stops waiting and reads that; the card can still be used. */
export function giveWayToMessage(channelId: string): void {
  for (const waiter of [...waiters.values()]) if (waiter.forKey && waiter.channelId === channelId) giveUp(waiter, "timeout");
}

/** The key is there. Everybody who waits for it goes on, whichever card it was given to. */
export function settleKey(name: string, answer: string): void {
  for (const waiter of [...waiters.values()]) if (waiter.forKey === name) resolveQuestion(waiter.id, answer, "form");
}

/** An answer to a question that nobody waits for any more, because its time ran out or the bot restarted. True once. */
export function answerLate(id: string, answer: string, source: string): boolean {
  return getDb()
    .prepare("UPDATE agent_questions SET status = 'answered', answer = ?, answer_source = ?, answered_at = ? WHERE id = ? AND status IN ('timeout', 'expired')")
    .run(answer, source, Date.now(), id).changes === 1;
}

/** Was this person asked? True as well when nobody in particular was, or nobody is asking any more. */
export function wasAsked(questionId: string, userId: string): boolean {
  const asked = waiters.get(questionId)?.userId;
  return !asked || asked === userId;
}

/**
 * Drop every question this channel's session is still waiting on. Called when
 * its turn is interrupted, stopped or crashes: otherwise the next message the
 * user types is taken as the answer to a question nobody is asking any more.
 */
export function cancelQuestionsFor(askedFrom: string): number {
  const open = [...waiters.values()].filter((w) => w.askedFrom === askedFrom);
  for (const waiter of open) giveUp(waiter, "cancelled");
  return open.length;
}

/** Is this channel's session waiting for somebody to answer it? */
export function isWaitingForAnswer(askedFrom: string): boolean {
  return [...waiters.values()].some((waiter) => waiter.askedFrom === askedFrom);
}

/** Number of live waiters — used by tests and diagnostics. */
export function liveQuestionCount(): number {
  return waiters.size;
}
