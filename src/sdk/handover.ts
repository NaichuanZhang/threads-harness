// ---------------------------------------------------------------------------
// What an agent is told about a conversation it was not part of
//
// Agents cannot read each other's records, so one that takes over a thread gets
// the text of it: what people and agents wrote here, from the bot's own database.
// The same goes for an agent that comes back, about what was said meanwhile. Tool
// calls are left out: the files are there to look at, and results go stale.
//
// It goes in front of the next message, and is capped: the first request and the
// newest messages matter most. The new message itself is never shortened.
// ---------------------------------------------------------------------------

import { getRecentMessages, type MessageWithContext } from "../db/index.js";
import { shortModelName } from "../shared/model-router.js";
import { conversationsAside, currentConversation } from "./conversations.js";
import { readForkOrigin } from "./fork.js";
import { git } from "./git.js";
import type { WorkDir } from "./work-dir.js";

/** Much more costs a lot, and helps little. */
const MAX_TOKENS = 16_000;
/** For a small context window: a quarter of it. */
const WINDOW_SHARE = 4;
/** One long message must not push out all others. */
const MESSAGE_SHARE = 4;
const MAX_ROWS = 500;
const MAX_STATUS_LINES = 30;
const TAG = "earlier_conversation";

export interface HandoverRequest {
  channelId: string;
  settings: Record<string, unknown> | undefined;
  /** Leave out what was said before this time (ms). 0: from the beginning. */
  since: number;
  /** Leave out what people wrote from this time on: the agent is given that anyway. */
  until: number;
  /** The agent's context window, when known. */
  window?: number;
  /** Can it look up the rest itself? */
  hasHistoryTool: boolean;
  /** The project folder, whose git state goes along. */
  work?: WorkDir;
}

export interface Handover {
  text: string;
  /** How many messages it has. */
  included: number;
  leftOut: number;
}

/** Roughly, and rather too many: four letters of English make a token, a Chinese character is about one. */
export function estimateTokens(text: string): number {
  const wide = text.match(/[^\x00-\x7f]/g)?.length ?? 0;
  return Math.ceil((text.length - wide) / 3.5) + wide;
}

/** The beginning and the end of a text that is too long. */
function shorten(text: string, maxTokens: number): string {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return text;
  const chars = Math.floor((text.length * maxTokens) / tokens);
  const head = Math.floor((chars * 2) / 3);
  return `${text.slice(0, head)}\n[… shortened …]\n${text.slice(text.length - (chars - head))}`;
}

function render(row: MessageWithContext, maxTokens: number): string {
  const who = row.role === "user" ? "User" : `Assistant${row.model ? ` (${shortModelName(row.model)})` : ""}`;
  const when = new Date(row.createdAt).toISOString().slice(0, 16).replace("T", " ");
  // The block must not end early.
  const text = row.content.replaceAll(`</${TAG}`, `< /${TAG}`);
  return `[${when} UTC] ${who}:\n${shorten(text, maxTokens)}`;
}

/** Which messages fit: the first request, then the newest ones. Oldest first. */
function choose(rows: MessageWithContext[], budget: number, keepFirst: boolean): { before: string[]; gap: number; after: string[] } {
  const most = Math.floor(budget / MESSAGE_SHARE);
  const first = keepFirst ? rows.findIndex(({ role }) => role === "user") : -1;
  const before = first >= 0 ? [render(rows[first], most)] : [];
  let left = budget - before.reduce((sum, text) => sum + estimateTokens(text), 0);

  const others = rows.slice(first + 1);
  const after: string[] = [];
  for (const row of [...others].reverse()) {
    const text = render(row, most);
    left -= estimateTokens(text);
    if (left < 0) break;
    after.unshift(text);
  }
  return { before, gap: rows.length - before.length - after.length, after };
}

/** When a thread was made, which is part of its Discord id. */
function madeAt(id: string): number {
  return /^\d{15,20}$/.test(id) ? Number((BigInt(id) >> 22n) + 1420070400000n) : 0;
}

function saidIn(channelId: string, since: number): MessageWithContext[] {
  // The database looks at the clock again, a moment later.
  const rows = getRecentMessages({ scope: { channelId }, sinceMs: Date.now() - since + 1000, limit: MAX_ROWS });
  // Without text it is a turn that only used tools. A side question is no part of the conversation.
  return rows.filter(({ createdAt, content, sideSession }) => createdAt >= since && content.trim() && !sideSession).reverse();
}

/** What was said here, and for a fork also what it was copied with. Oldest first. */
function saidSince({ channelId, settings, since, until }: HandoverRequest): MessageWithContext[] {
  const own = saidIn(channelId, since).filter(({ role, createdAt }) => role !== "user" || createdAt < until);
  const having = [currentConversation(settings), ...conversationsAside(settings)];
  const origin = having.map((one) => readForkOrigin({ forkedFrom: one?.forkedFrom })).find(Boolean);
  if (!origin) return own;
  const forkedAt = madeAt(channelId);
  return [...saidIn(origin.channelId, since).filter(({ createdAt }) => createdAt < forkedAt), ...own];
}

/** Which files are changed, for a thread in a repository. Empty for any other. */
async function gitState(work: WorkDir | undefined): Promise<string[]> {
  if (!work) return [];
  try {
    const [status, commits] = await Promise.all([
      git(work.dir, "status", "--short", "--branch"),
      git(work.dir, "log", "--oneline", "-5"),
    ]);
    const lines = status.split("\n");
    const more = lines.length - MAX_STATUS_LINES;
    return [
      "",
      "Git, in the project folder:",
      ...lines.slice(0, MAX_STATUS_LINES),
      ...(more > 0 ? [`(and ${more} more files)`] : []),
      "Last commits:",
      commits,
    ];
  } catch {
    // No repository, or one without a commit. The agent can look for itself.
    return [];
  }
}

const JOINING = [
  "You are joining a thread that already has a conversation, which you have no record of. This is what was",
  "written in it so far.",
].join(" ");
const RETURNING = "Another agent has answered in this thread meanwhile. This is what was written since you last did.";
const RULES = [
  "It is background, not a request: do not answer it or do its work again unless the message after it asks for",
  "that. It leaves out tool calls and their results. The files are as they were left, so look at them before you",
  "rely on what it says about them.",
].join(" ");

/** Undefined when there is nothing to tell. */
export async function buildHandover(request: HandoverRequest): Promise<Handover | undefined> {
  const { since, window, hasHistoryTool, work } = request;
  const rows = saidSince(request);
  if (rows.length === 0) return undefined;
  const budget = Math.min(MAX_TOKENS, window ? Math.floor(window / WINDOW_SHARE) : MAX_TOKENS);
  const { before, gap, after } = choose(rows, budget, since === 0);
  const lookUp = hasHistoryTool ? "; `get_conversation_history` has them" : "";
  const messages = [...before, ...(gap > 0 ? [`[${gap} messages left out${lookUp}]`] : []), ...after];
  const text = [
    `<${TAG}>`,
    `${since === 0 ? JOINING : RETURNING} ${RULES}`,
    "",
    messages.join("\n\n"),
    ...(await gitState(work)),
    `</${TAG}>`,
  ].join("\n");
  return { text, included: before.length + after.length, leftOut: gap };
}
