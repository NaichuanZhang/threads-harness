// ---------------------------------------------------------------------------
// Guest servers — Discord side
//
// Listed members of a server chat with the bot wherever it answers there, by the
// same rules as for everybody else: every message, or only mentions where a channel
// or the server is set to that. They get the limited assistant of the guest threads,
// without any tools, and never an agent, also when one works in the same thread.
// ---------------------------------------------------------------------------

import { PermissionFlagsBits, type Message, type ThreadChannel } from "discord.js";
import { createThreadForReply, isForBot, opensThread } from "../bot/messages.js";
import { getClearCutoff, getConfig, setConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { claude } from "../providers/claude/index.js";
import { isRestarting } from "../restart.js";
import { plannedAgent } from "../sdk/index.js";
import type { GuestServer } from "../shared/config.js";
import { historyText } from "../shared/message-text.js";
import { resolveModelFor } from "../shared/models.js";
import { parseServerPrefix } from "../shared/thread-model.js";
import { dayOf, fitted, HISTORY_MESSAGES, limitState, type LimitState, readOperatorPrompt, reply, roleOf, withBotNamed } from "./reply.js";
import { runGuestTurn, type GuestThreadMessage } from "./turn.js";

const log = createLogger("bot");

type Asked = { message: Message; server: GuestServer };

/** Places where an answer is on its way, and what arrived there meanwhile. */
const waiting = new Map<string, readonly Asked[]>();

/** Answer a member's message, if it is for the bot. */
export async function handleGuestServerMessage(message: Message, server: GuestServer): Promise<void> {
  if (isRestarting() || !isForBot(message)) return;
  // A sticker, say. There is nothing to answer.
  if (!historyText(message)) return;
  if (!isForClaude(message)) return;

  // A thread has the id of the message it was opened on.
  const place = opensThread(message) ? message.id : message.channelId;
  const before = waiting.get(place);
  waiting.set(place, [...(before ?? []), { message, server }]);
  if (before) return;
  try {
    for (let next = takeNext(place); next.length > 0; next = takeNext(place)) await answerOrApologize(next);
  } finally {
    waiting.delete(place);
  }
}

/** All that one person is waiting for. Whoever has waited longest comes first. */
function takeNext(place: string): readonly Asked[] {
  const all = waiting.get(place) ?? [];
  const isNext = ({ message }: Asked) => message.author.id === all[0]!.message.author.id;
  waiting.set(place, all.filter((asked) => !isNext(asked)));
  return all.filter(isNext);
}

/**
 * The answer comes from Anthropic's API, so it must not be given where somebody else was
 * chosen to read the conversation: a model server, or another agent.
 */
function isForClaude(message: Message): boolean {
  const { provider, server } = plannedAgent(message.channelId, parentIdOf(message));
  if (provider === claude && server === undefined && !namesServer(message)) return true;
  log.info("Did not answer a server guest: this is not for Claude's own API", { channelId: message.channelId, messageId: message.id });
  return false;
}

const withoutMentions = (message: Message): string => message.content.replace(/<@!?\d+>/g, "").trim();

/** `[<server>] …` says who may read a message, whoever wrote it. */
const namesServer = (message: Message): boolean => parseServerPrefix(withoutMentions(message)) !== undefined;

const isCleared = (message: Message): boolean =>
  message.createdTimestamp <= (getClearCutoff(message.channelId, parentIdOf(message)) ?? 0);

const parentIdOf = ({ channel }: Message): string | null => (channel.isThread() ? channel.parentId : null);

async function answerOrApologize(asked: readonly Asked[]): Promise<void> {
  const { message, server } = asked.at(-1)!;
  try {
    // They may have waited, and meanwhile the model was changed or the conversation cleared.
    if (isCleared(message) || !isForClaude(message)) return;
    await answer(asked.map((one) => one.message), server);
  } catch (err) {
    log.error("Could not answer a server guest", err, { channelId: message.channelId });
    await reply(message, server.notices.error).catch(() => {});
  }
}

async function answer(asked: readonly Message[], server: GuestServer): Promise<void> {
  const message = asked.at(-1)!;
  const userId = message.author.id;
  const limit = countServerGuest(server, userId);
  if (limit !== "ok") {
    log.warn("A server guest is over the daily limit", { guildId: server.guildId, userId });
    if (limit === "reached") await reply(message, server.notices.limit);
    return;
  }
  const operatorPrompt = readOperatorPrompt(server.promptFile);
  const botId = message.client.user.id;
  if ("sendTyping" in message.channel) message.channel.sendTyping().catch(() => {});

  // What else is said in a channel is not part of a conversation that starts here.
  const conversation = opensThread(message) ? asked : await readConversation(asked);
  const { text } = await runGuestTurn({
    thread: { tools: [] },
    marked: true,
    model: server.model || resolveModelFor(claude),
    operatorPrompt,
    messages: conversation.map((m) => ({ ...describe(m, server, botId), ...(asked.some(({ id }) => id === m.id) ? { answerThis: true } : {}) })),
    context: { threadId: message.channelId, userId, messageId: message.id },
  });
  const said = text || server.notices.noAnswer;
  // Only now, so that a failure leaves no empty thread.
  const thread = opensThread(message) ? await createThreadForReply(message, withoutMentions(message)) : null;
  await (thread ? openWith(thread, userId, said) : reply(message, said));
  log.info("Answered a server guest", { guildId: server.guildId, channelId: thread?.id ?? message.channelId, userId });
}

/** The first message of a new thread. It names the member, because it cannot be a reply to one in the channel above. */
async function openWith(thread: ThreadChannel, userId: string, text: string): Promise<void> {
  await thread.send({ content: fitted(`<@${userId}> ${text}`), allowedMentions: { users: [userId] } });
}

function describe(message: Message, server: GuestServer, botId: string): GuestThreadMessage {
  return {
    at: message.createdAt.toISOString(),
    role: roleOf(message.author.id, server.userIds, botId),
    name: message.author.username,
    text: withBotNamed(historyText(message), botId),
    attachments: [],
  };
}

/** The newest messages with those to answer, oldest first: what the member can read there, and `/clear` left. */
async function readConversation(asked: readonly Message[]): Promise<Message[]> {
  const { channel, author } = asked.at(-1)!;
  if (channel.isDMBased() || !channel.permissionsFor(author)?.has(PermissionFlagsBits.ReadMessageHistory)) return asked.slice(-HISTORY_MESSAGES);
  const recent = [...(await channel.messages.fetch({ limit: HISTORY_MESSAGES })).values()];
  // What a thread was opened on is in the channel above it.
  const starter = channel.isThread() && recent.length < HISTORY_MESSAGES ? await channel.fetchStarterMessage().catch(() => null) : null;
  const all = new Map([...(starter ? [starter] : []), ...recent, ...asked].map((message) => [message.id, message]));
  return [...all.values()]
    .filter((message) => !message.system && !isCleared(message) && !namesServer(message))
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .slice(-HISTORY_MESSAGES);
}

/** Count one answer against the person's day in this server. One row per server, that starts again every day. */
export function countServerGuest(server: GuestServer, userId: string, now: Date = new Date()): LimitState {
  const key = `guest_usage:${server.guildId}`;
  const day = dayOf(now);
  const saved = JSON.parse(getConfig(key) ?? "{}") as { day?: string; counts?: Record<string, number> };
  const counts = saved.day === day ? (saved.counts ?? {}) : {};
  const count = counts[userId] ?? 0;
  const state = limitState(count, server.dailyLimit);
  if (state !== "over") setConfig(key, JSON.stringify({ day, counts: { ...counts, [userId]: count + 1 } }));
  return state;
}
