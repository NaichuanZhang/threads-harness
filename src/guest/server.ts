// ---------------------------------------------------------------------------
// Guest servers — Discord side
//
// Listed members of a server chat with the bot wherever it answers there, by the
// same rules as for everybody else: every message, or only mentions where a channel
// or the server is set to that. They get the limited assistant of the guest threads,
// without any tools, and never an agent, also when one works in the same thread. Who
// answers them can be somebody else than that agent, and then only gets what members wrote.
// ---------------------------------------------------------------------------

import { PermissionFlagsBits, type Message, type ThreadChannel } from "discord.js";
import { createThreadForReply, isForBot, opensThread } from "../bot/messages.js";
import { isGuestAnswer, noteGuestAnswer } from "../db/guest-answers.js";
import { getClearCutoff } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { isSameConnection } from "../providers/claude/auth.js";
import { claude } from "../providers/claude/index.js";
import { isRestarting } from "../restart.js";
import { plannedAgent } from "../sdk/index.js";
import { guestServerFor, isUserAllowed } from "../shared/access.js";
import type { GuestServer } from "../shared/config.js";
import { isSameServer } from "../shared/local-model.js";
import { historyText } from "../shared/message-text.js";
import { parseServerPrefix } from "../shared/thread-model.js";
import { countToday, type LimitState } from "../shared/daily-limit.js";
import { answeredBy, cleanError, serverFor } from "./answered-by.js";
import { fitted, HISTORY_MESSAGES, readOperatorPrompt, reply, roleOf, withBotNamed } from "./reply.js";
import { runGuestTurn, type GuestThreadMessage } from "./turn.js";

const log = createLogger("bot");

/** Discord's most for one request: an agent at work fills the place with messages that are left out. */
const READ_MESSAGES = 100;

/** Places where an answer is on its way, and what arrived there meanwhile. */
const waiting = new Map<string, readonly Message[]>();

/** Answer a member's message, if it is for the bot. */
export async function handleGuestServerMessage(message: Message, server: GuestServer): Promise<void> {
  if (isRestarting() || !isForBot(message)) return;
  // A sticker, say. There is nothing to answer.
  if (!historyText(message)) return;
  if (!mayRead(message, server)) return;

  // A thread has the id of the message it was opened on.
  const place = opensThread(message) ? message.id : message.channelId;
  const before = waiting.get(place);
  waiting.set(place, [...(before ?? []), message]);
  if (before) return;
  try {
    for (let next = takeNext(place); next.length > 0; next = takeNext(place)) await answerOrApologize(next);
  } finally {
    waiting.delete(place);
  }
}

/** All that one person is waiting for. Whoever has waited longest comes first. */
function takeNext(place: string): readonly Message[] {
  const all = waiting.get(place) ?? [];
  const isNext = (message: Message) => message.author.id === all[0]!.author.id;
  waiting.set(place, all.filter((message) => !isNext(message)));
  return all.filter(isNext);
}

/**
 * What of a place the answerer may be given. Somebody was chosen to read the conversation:
 * the bot's own connection, a model server or another agent. An answer from anybody else would
 * hand it on, so then it is made of what members wrote, if the operator has said who answers
 * them, and there is none if not. A message that names a server is for nobody else.
 */
function mayRead(message: Message, entry: GuestServer): "everything" | "members" | undefined {
  const { provider, server } = plannedAgent(message.channelId, parentIdOf(message));
  const isSame = provider === claude && isSameServer(server, serverFor(entry));
  if (!isForOther(message, entry)) {
    // With nobody named, Claude counts as one, however its agents reach it.
    if (!entry.server && isSame) return "everything";
    if (entry.server) return isSame && (server || isSameConnection()) ? "everything" : "members";
  }
  log.info("Did not answer a server guest: somebody else was chosen to read this", { channelId: message.channelId, messageId: message.id });
  return undefined;
}

const withoutMentions = (message: Message): string => message.content.replace(/<@!?\d+>/g, "").trim();

/** `[<server>] …` says who may read a message, whoever wrote it. */
function isForOther(message: Message, entry: GuestServer): boolean {
  const named = parseServerPrefix(withoutMentions(message));
  return named !== undefined && !isSameServer(named.server, serverFor(entry));
}

/** A member wrote it, or it is one of these answers. Whoever has an agent writes to that, whether they are listed or not. */
const isWithMembers = ({ id, author }: Message, { userIds }: GuestServer, botId: string): boolean =>
  author.id === botId ? isGuestAnswer(id) : userIds.includes(author.id) && !isUserAllowed(author.id);

const isCleared = (message: Message): boolean =>
  message.createdTimestamp <= (getClearCutoff(message.channelId, parentIdOf(message)) ?? 0);

const parentIdOf = ({ channel }: Message): string | null => (channel.isThread() ? channel.parentId : null);

async function answerOrApologize(asked: readonly Message[]): Promise<void> {
  const message = asked.at(-1)!;
  // Again: they may have waited while the operator changed the entry, or took them out of it.
  const server = guestServerFor(message.guildId, message.author.id);
  if (!server) return;
  try {
    // So may the model, or the conversation was cleared.
    const scope = isCleared(message) ? undefined : mayRead(message, server);
    if (scope) await answer(asked, server, scope);
  } catch (err) {
    log.error("Could not answer a server guest", err, { channelId: message.channelId });
    await reply(message, server.notices.error).catch(() => {});
  }
}

async function answer(asked: readonly Message[], server: GuestServer, scope: "everything" | "members"): Promise<void> {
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
  const isForIt = (one: Message) => !isForOther(one, server) && (scope === "everything" || isWithMembers(one, server, botId));
  const conversation = opensThread(message) ? asked : await readConversation(asked, isForIt);
  const { clean, ...by } = await answeredBy(server);
  const { text } = await runGuestTurn({
    thread: { tools: [] },
    marked: true,
    ...by,
    operatorPrompt,
    messages: conversation.map((m) => ({ ...describe(m, server, botId), ...(asked.some(({ id }) => id === m.id) ? { answerThis: true } : {}) })),
    context: { threadId: message.channelId, userId, messageId: message.id },
  }).catch((err: unknown) => {
    throw cleanError(err, { clean });
  });
  const said = clean(text) || server.notices.noAnswer;
  // Only now, so that a failure leaves no empty thread.
  const thread = opensThread(message) ? await createThreadForReply(message, withoutMentions(message)) : null;
  const sent = await (thread ? openWith(thread, userId, said) : reply(message, said));
  noteGuestAnswer(sent.id);
  log.info("Answered a server guest", { guildId: server.guildId, channelId: thread?.id ?? message.channelId, userId });
}

/** The first message of a new thread. It names the member, because it cannot be a reply to one in the channel above. */
async function openWith(thread: ThreadChannel, userId: string, text: string): Promise<Message> {
  return thread.send({ content: fitted(`<@${userId}> ${text}`), allowedMentions: { users: [userId] } });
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
async function readConversation(asked: readonly Message[], isForIt: (message: Message) => boolean): Promise<Message[]> {
  const { channel, author } = asked.at(-1)!;
  if (channel.isDMBased() || !channel.permissionsFor(author)?.has(PermissionFlagsBits.ReadMessageHistory)) return asked.slice(-HISTORY_MESSAGES);
  const recent = [...(await channel.messages.fetch({ limit: READ_MESSAGES })).values()];
  // What a thread was opened on is in the channel above it.
  const starter = channel.isThread() && recent.length < READ_MESSAGES ? await channel.fetchStarterMessage().catch(() => null) : null;
  const all = new Map([...(starter ? [starter] : []), ...recent, ...asked].map((message) => [message.id, message]));
  return [...all.values()]
    .filter((message) => !message.system && !isCleared(message) && isForIt(message))
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .slice(-HISTORY_MESSAGES);
}

/** Count one answer against the person's day in this server. */
export const countServerGuest = (server: GuestServer, userId: string, now?: Date): LimitState =>
  countToday(`guest_usage:${server.guildId}`, userId, server.dailyLimit, now);
