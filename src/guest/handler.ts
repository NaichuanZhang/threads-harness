// ---------------------------------------------------------------------------
// Guest threads — Discord side
//
// Decides whether a message in a guest thread gets an answer, keeps one turn
// running per thread, and enforces the daily limit.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ComponentType, type Message } from "discord.js";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { isDirectMention, isGuestAllowed, isUserAllowed } from "../shared/access.js";
import { claude } from "../providers/claude/index.js";
import type { GuestThread } from "../shared/config.js";
import { resolveModelFor } from "../shared/models.js";
import { DATA_DIR } from "../shared/paths.js";
import { runGuestTurn, type GuestThreadMessage } from "./turn.js";

const log = createLogger("bot");

const HISTORY_MESSAGES = 20;
const DISCORD_CHARS = 2000;
const USAGE_SETTING = "guestUsage";

type Turn = typeof runGuestTurn;

/** Threads with a turn running, and the newest message that arrived meanwhile. */
const running = new Map<string, Message | null>();

export type LimitState = "ok" | "reached" | "over";

/** Count one turn against today's limit. "reached" is returned once a day, for the notice. */
export function countGuestTurn(thread: GuestThread, now: Date = new Date()): LimitState {
  const day = now.toLocaleDateString("en-CA");
  const settings = getChannelConfig(thread.threadId)?.settings ?? {};
  const saved = settings[USAGE_SETTING] as { day?: string; count?: number } | undefined;
  const count = saved?.day === day && typeof saved.count === "number" ? saved.count : 0;
  if (count > thread.dailyLimit) return "over";
  setChannelConfig(thread.threadId, {
    settings: { ...settings, [USAGE_SETTING]: { day, count: count + 1 } },
  });
  return count === thread.dailyLimit ? "reached" : "ok";
}

function describe(message: Message, thread: GuestThread, botId: string): GuestThreadMessage {
  const { author } = message;
  const role =
    author.id === botId ? "assistant"
    : thread.userIds.includes(author.id) ? "guest"
    : isUserAllowed(author.id) ? "operator"
    : "other";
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
    role,
    name: author.username,
    text: message.content.replaceAll(`<@${botId}>`, "@assistant").replaceAll(`<@!${botId}>`, "@assistant") + poll + buttons,
    attachments: [...message.attachments.values()].map((a) => a.name),
  };
}

async function reply(message: Message, content: string): Promise<void> {
  await message.reply({
    content: content.length > DISCORD_CHARS ? `${content.slice(0, DISCORD_CHARS - 1)}…` : content,
    // Model text must not be able to ping anyone but the person it answers.
    allowedMentions: { parse: [], repliedUser: true },
  });
}

async function answer(message: Message, thread: GuestThread, botId: string, turn: Turn): Promise<void> {
  const limit = countGuestTurn(thread);
  if (limit !== "ok") {
    log.warn("Guest thread is over its daily limit", { threadId: thread.threadId });
    if (limit === "reached") await reply(message, thread.notices.limit);
    return;
  }
  // Read every time, so an edit applies at once. A missing file throws: better an
  // error than answering guests without the operator's instructions.
  const operatorPrompt = readFileSync(resolve(DATA_DIR, thread.promptFile), "utf8");
  if (!operatorPrompt.trim()) throw new Error(`${thread.promptFile} is empty`);

  if ("sendTyping" in message.channel) message.channel.sendTyping().catch(() => {});
  const history = await message.channel.messages.fetch({ limit: HISTORY_MESSAGES });
  const messages = [...history.values()]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => describe(m, thread, botId));
  const result = await turn({
    thread,
    model: thread.model || resolveModelFor(claude),
    operatorPrompt,
    messages,
    context: { threadId: thread.threadId, userId: message.author.id, messageId: message.id },
  });
  log.info("Answered in a guest thread", {
    threadId: thread.threadId,
    userId: message.author.id,
    tools: result.toolsUsed.join(","),
  });
  // Silence is fine after a tool that posted something, not after a refusal.
  const text = result.text || (result.toolsUsed.length ? "" : thread.notices.noAnswer);
  if (text) await reply(message, text);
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
    running.set(thread.threadId, message);
    return;
  }
  let next: Message | null = message;
  try {
    while (next) {
      const current: Message = next;
      running.set(thread.threadId, null);
      try {
        await answer(current, thread, botId, turn);
      } catch (err) {
        log.error("Guest thread turn failed", err, { threadId: thread.threadId });
        await reply(current, thread.notices.error).catch(() => {});
      }
      next = running.get(thread.threadId) ?? null;
    }
  } finally {
    running.delete(thread.threadId);
  }
}
