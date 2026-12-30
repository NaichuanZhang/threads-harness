// ---------------------------------------------------------------------------
// Guest threads — Discord side
//
// Decides whether a message in a guest thread gets an answer, keeps one turn
// running per thread, and enforces the daily limit.
// ---------------------------------------------------------------------------

import { ComponentType, type Message } from "discord.js";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { isDirectMention, isGuestAllowed } from "../shared/access.js";
import type { GuestThread } from "../shared/config.js";
import { answeredBy } from "./answered-by.js";
import { dayOf, limitState, type LimitState } from "../shared/daily-limit.js";
import { HISTORY_MESSAGES, readOperatorPrompt, reply, roleOf, withBotNamed } from "./reply.js";
import { runGuestTurn, type GuestThreadMessage } from "./turn.js";

const log = createLogger("bot");

const USAGE_SETTING = "guestUsage";

type Turn = typeof runGuestTurn;

/** A message, and the thread's entry when it came: who reads it can have changed since the one before. */
type Asked = { message: Message; thread: GuestThread };

/** Threads with a turn running, and the newest message that arrived meanwhile. */
const running = new Map<string, Asked | null>();

/** Count one turn against today's limit. */
export function countGuestTurn(thread: GuestThread, now: Date = new Date()): LimitState {
  const day = dayOf(now);
  const settings = getChannelConfig(thread.threadId)?.settings ?? {};
  const saved = settings[USAGE_SETTING] as { day?: string; count?: number } | undefined;
  const count = saved?.day === day && typeof saved.count === "number" ? saved.count : 0;
  const state = limitState(count, thread.dailyLimit);
  if (state === "over") return state;
  setChannelConfig(thread.threadId, {
    settings: { ...settings, [USAGE_SETTING]: { day, count: count + 1 } },
  });
  return state;
}

function describe(message: Message, thread: GuestThread, botId: string): GuestThreadMessage {
  const { author } = message;
  const poll = message.poll
    ? `\n[poll: ${message.poll.question.text} | ${[...message.poll.answers.values()].map((a) => a.text).join(" / ")}]`
    : "";
  const labels = message.components.flatMap((row) =>
    row.type === ComponentType.ActionRow
      ? row.components.flatMap((c) => (c.type === ComponentType.Button && c.label ? [`${c.label}${c.disabled ? " (closed)" : ""}`] : []))
      : [],
  );
  const buttons = labels.length ? `\n[buttons: ${labels.join(" / ")}]` : "";
  return {
    at: message.createdAt.toISOString(),
    role: roleOf(author.id, thread.userIds, botId),
    name: author.username,
    text: withBotNamed(message.content, botId) + poll + buttons,
    attachments: [...message.attachments.values()].map((a) => a.name),
  };
}

async function answer(message: Message, thread: GuestThread, botId: string, turn: Turn): Promise<void> {
  const limit = countGuestTurn(thread);
  if (limit !== "ok") {
    log.warn("Guest thread is over its daily limit", { threadId: thread.threadId });
    if (limit === "reached") await reply(message, thread.notices.limit);
    return;
  }
  const operatorPrompt = readOperatorPrompt(thread.promptFile);

  if ("sendTyping" in message.channel) message.channel.sendTyping().catch(() => {});
  const history = await message.channel.messages.fetch({ limit: HISTORY_MESSAGES });
  const messages = [...history.values()]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => describe(m, thread, botId));
  const { clean, ...by } = await answeredBy(thread);
  const context = { threadId: thread.threadId, userId: message.author.id, messageId: message.id };
  const result = await turn({ thread, ...by, operatorPrompt, messages, context }).catch((err: unknown) => {
    // The log too: /logs shows it in Discord.
    throw thread.server ? Object.assign(new Error(clean(String((err as Error)?.message ?? err))), { stack: clean(String((err as Error)?.stack ?? "")) }) : err;
  });
  log.info("Answered in a guest thread", {
    threadId: thread.threadId,
    userId: message.author.id,
    tools: result.toolsUsed.join(","),
  });
  // Silence is fine after a tool that posted something, not after a refusal.
  const text = result.text || (result.toolsUsed.length ? "" : thread.notices.noAnswer);
  if (text) await reply(message, clean(text));
}

/**
 * Handle any message in a guest thread. Only a direct @mention from someone
 * allowed there is answered; everything else is ignored without a trace.
 */
export async function handleGuestMessage(
  message: Message,
  thread: GuestThread,
  turn: Turn = runGuestTurn,
): Promise<void> {
  const botId = message.client.user?.id;
  if (!botId || isRestarting() || message.author.bot || message.system) return;
  if (!isGuestAllowed(thread, message.author.id)) return;
  if (!isDirectMention(message.content, botId)) return;

  // One turn at a time. Messages that arrive meanwhile are answered together,
  // since the next turn reads the whole thread again.
  if (running.has(thread.threadId)) {
    running.set(thread.threadId, { message, thread });
    return;
  }
  let next: Asked | null = { message, thread };
  try {
    while (next) {
      const current: Asked = next;
      running.set(thread.threadId, null);
      try {
        await answer(current.message, current.thread, botId, turn);
      } catch (err) {
        log.error("Guest thread turn failed", err, { threadId: thread.threadId });
        await reply(current.message, current.thread.notices.error).catch(() => {});
      }
      next = running.get(thread.threadId) ?? null;
    }
  } finally {
    running.delete(thread.threadId);
  }
}
