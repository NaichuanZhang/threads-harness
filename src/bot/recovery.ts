// ---------------------------------------------------------------------------
// After a restart: the messages nobody has answered
//
// Two kinds. Those the bot had taken when it went down (db/waiting.ts), and those
// that were sent while it was down, which Discord does not deliver later.
//
// A message is answered now only when no agent has worked on it. An agent that has
// may have pushed code or sent something already, and doing that twice is worse than
// not finishing, so then the thread is told and the user decides.
// ---------------------------------------------------------------------------

import { setTimeout as sleep } from "node:timers/promises";
import { SnowflakeUtil, type Client, type Message, type TextBasedChannel } from "discord.js";
import { describeError, isTemporaryError } from "../cron/errors.js";
import { getChannelConfig } from "../db/index.js";
import { addSideMessage, sideSessionOf } from "../db/side-sessions.js";
import {
  addWaiting,
  forgetWaiting,
  lastSeen,
  listWaiting,
  type WaitingMessage,
} from "../db/waiting.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { hasConversation } from "../sdk/conversations.js";
import { getAppConfig, profileAt } from "../shared/config.js";
import { isQuiet } from "../shared/profiles.js";
import { allowedUsers, guestThreadFor, mayWriteIn } from "../shared/access.js";
import { compareIds } from "../shared/discord-utils.js";
import { holdMessages, receiveMessage, wasTaken } from "./client.js";
import { isForBot } from "./messages.js";

const log = createLogger("bot");

/** Older messages are not answered any more: by now they would come as a surprise. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Each can start an agent of its own, and they all start at once. The newest count. */
const MAX_MISSED = 20;
/** The most Discord returns in one answer. */
const PAGE = 100;
/** Enough for a busy channel, and an end to reading one that never stops. */
const MAX_PAGES = 10;
/** A message that was there at this many restarts may be what causes them. */
const MAX_TRIES = 2;
/** When Discord cannot be reached. What is not found now is not looked for again. */
const RETRY_AFTER_MS = [1_000, 3_000, 6_000];
/** New messages wait for the old ones, but not longer than this. */
const MAX_HOLD_MS = 30_000;

export interface LeftBehind {
  waiting: WaitingMessage[];
  lastSeen: string | undefined;
  /** Lets new messages in. */
  release: () => void;
  /** When this start began. */
  at: number;
  /**
   * Settles when missed messages have been looked for, after half a minute at the latest.
   * Until then nobody else may react or reply as the bot, or one of them looks answered.
   */
  looked: Promise<void>;
  doneLooking: () => void;
}

/** `isNew`: no bot has seen it before. */
type Again = { message: Message; tries: number; isNew?: true };

/**
 * What the last run left. To be read before the bot connects, because new messages
 * change it. They wait from here on, until recoverMessages() is done.
 */
export function readLeftBehind(): LeftBehind {
  let doneLooking = () => {};
  const looked = new Promise<void>((resolve) => (doneLooking = resolve));
  return { waiting: listWaiting(), lastSeen: lastSeen(), release: holdMessages(), at: Date.now(), looked, doneLooking };
}

/** Answer what can be answered, and say so where something was cut off. Never throws. */
export async function recoverMessages(client: Client, left: LeftBehind): Promise<void> {
  const enough = setTimeout(() => {
    log.warn("Still looking for messages from before the start, taking new ones meanwhile");
    left.doneLooking();
    left.release();
  }, MAX_HOLD_MS);
  enough.unref();
  try {
    // Those that also arrived the usual way are taken care of, and have a row if they need one.
    const missed = (await findMissed(client, left)).filter(({ message }) => !wasTaken(message.id));
    left.doneLooking();
    // Another restart must not lose them.
    for (const { message } of missed) addWaiting({ messageId: message.id, channelId: message.channelId });

    await reportUnfinished(client, left.waiting);
    const notStarted = await findNotStarted(client, left.waiting);

    const again = [...notStarted, ...missed].sort((a, b) => compareIds(a.message.id, b.message.id));
    for (const one of again) await answerAgain(one);
    if (again.length > 0) log.info("Answering messages from before the start", { waiting: notStarted.length, missed: missed.length });
  } catch (err) {
    log.error("Could not recover the messages from before the start", err);
  } finally {
    clearTimeout(enough);
    left.doneLooking();
    left.release();
  }
}

/** Ask Discord for something, again after a while when it cannot be reached. */
async function patiently<T>(ask: () => Promise<T>): Promise<T> {
  for (const wait of RETRY_AFTER_MS) {
    try {
      return await ask();
    } catch (err) {
      if (!isTemporaryError(err)) throw err;
      await sleep(wait);
    }
  }
  return ask();
}

// ---------------------------------------------------------------------------
// Taken before the restart
// ---------------------------------------------------------------------------

/** Tell each conversation whose agent was cut off, once. A side question is told on its own. */
async function reportUnfinished(client: Client, waiting: WaitingMessage[]): Promise<void> {
  const cutOff = waiting.filter((row) => row.startedIn !== null);
  const aside = cutOff.filter((row) => sideSessionOf(row.messageId) !== undefined);
  for (const row of aside) await reportSideQuestion(client, row);
  const started = cutOff.filter((row) => !aside.includes(row));
  for (const conversation of new Set(started.map((row) => row.startedIn!))) {
    const ids = started.filter((row) => row.startedIn === conversation).map((row) => row.messageId);
    await whileReachable(ids, async () => {
      const channel = await patiently(() => client.channels.fetch(conversation));
      if (!channel?.isSendable()) return;
      // Without a stored conversation, "continue" would mean nothing to the agent.
      const next = hasConversation(getChannelConfig(conversation)?.settings) ? 'Say "continue" to go on from there.' : "Please send it again if you still need it.";
      const profile = profileAt(conversation, channel.isThread() ? channel.parentId : null);
      await channel.send(
        profile && isQuiet(profile)
          ? profile.notices.error
          : `-# 🔄 I restarted before finishing this. Part of it may be done, so I did not start it again. ${next}`,
      );
      forgetWaiting(ids);
    });
  }
}

/** As a reply to the question, because the conversation around it may be fine. */
async function reportSideQuestion(client: Client, { messageId, startedIn }: WaitingMessage): Promise<void> {
  const side = sideSessionOf(messageId);
  await whileReachable([messageId], async () => {
    const channel = await patiently(() => client.channels.fetch(startedIn!));
    if (!channel?.isSendable() || !side) return;
    const next = side.sdkSessionId === null ? "Please ask it again if you still need it." : "Reply here to go on with it.";
    const notice = await channel.send({
      content: `-# 🔄 I restarted before answering this btw. ${next}`,
      reply: { messageReference: messageId, failIfNotExists: false },
    });
    addSideMessage(notice.id, side.id);
    forgetWaiting([messageId]);
  });
}

/** The messages no agent has worked on, as they are in Discord now. */
async function findNotStarted(client: Client, waiting: WaitingMessage[]): Promise<Again[]> {
  const found: Again[] = [];
  for (const row of waiting.filter((w) => w.startedIn === null)) {
    await whileReachable([row.messageId], async () => {
      const channel = await patiently(() => client.channels.fetch(row.channelId));
      if (channel?.isTextBased()) found.push({ message: await patiently(() => channel.messages.fetch(row.messageId)), tries: row.tries });
      else forgetWaiting([row.messageId]);
    });
  }
  return found;
}

/**
 * Run something that asks Discord. When it says no, the message or channel is gone,
 * and so are the rows. When it cannot be reached, they stay for the next start.
 */
async function whileReachable(messageIds: string[], run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    const temporary = isTemporaryError(err);
    if (!temporary) forgetWaiting(messageIds);
    log.warn(`Could not get back to a message from before the start${temporary ? ", trying again at the next one" : ""}`, {
      messageIds,
      error: describeError(err),
    });
  }
}

/** Hand it over as if it had just arrived: the same checks, and a new row. */
async function answerAgain({ message, tries, isNew }: Again): Promise<void> {
  if (isRestarting() || wasTaken(message.id)) return;
  forgetWaiting([message.id]);
  if (tries < MAX_TRIES) {
    await receiveMessage(message, tries + 1, isNew);
    return;
  }
  log.error("A message was left unanswered, because the bot restarted each time it was started", undefined, { messageId: message.id });
  await message
    .reply("⚠️ I restarted each time I started on this message, so I left it. Please send it again if you still need it.")
    .catch((err) => log.warn("Could not say that a message was left", { error: describeError(err) }));
}

// ---------------------------------------------------------------------------
// Sent while the bot was down
// ---------------------------------------------------------------------------

async function findMissed(client: Client, left: LeftBehind): Promise<Again[]> {
  // The first start: nobody knows what was seen.
  if (!left.lastSeen) return [];
  const dayAgo = SnowflakeUtil.generate({ timestamp: Date.now() - MAX_AGE_MS }).toString();
  const after = compareIds(left.lastSeen, dayAgo) > 0 ? left.lastSeen : dayAgo;

  const known = new Set(left.waiting.map((row) => row.messageId));
  const found: Message[] = [];
  for (const channel of await channelsWithNews(client, after)) {
    const messages = await messagesAfter(channel, after);
    const isAnswered = answeredBefore(messages, client.user?.id, isQuietIn(channel) ? left.at : 0);
    found.push(...messages.filter((m) => !known.has(m.id) && !wasTaken(m.id) && !isAnswered(m) && mayWriteIn(m.author.id, m.channelId, parentOf(channel)) && isForBot(m)));
  }
  const newest = found.sort((a, b) => compareIds(a.id, b.id)).slice(-MAX_MISSED);
  if (newest.length < found.length) {
    log.warn(`Only the newest ${MAX_MISSED} messages sent while the bot was down are answered`, { left: found.length - newest.length });
  }
  return newest.map((message) => ({ message, tries: 0, isNew: true }));
}

const parentOf = (channel: TextBasedChannel): string | null => (channel.isThread() ? channel.parentId : null);

function isQuietIn(channel: TextBasedChannel): boolean {
  const profile = profileAt(channel.id, parentOf(channel));
  return profile !== undefined && isQuiet(profile);
}

/**
 * Which of these the bot has dealt with already. Then they were not sent while it was
 * down: it was started with older data, from a backup or a copy on another machine, and
 * does not know what it has answered since. Its reaction, reply or thread says so. With
 * a quiet profile it leaves none, so there it is that it wrote something later, before
 * `quietUntil`, this start: what it writes now can be a job's.
 */
function answeredBefore(messages: readonly Message[], me: string | undefined, quietUntil: number): (message: Message) => boolean {
  const own = messages.filter(({ author }) => author.id === me);
  const replied = new Set(own.map(({ reference }) => reference?.messageId));
  const lastWords = Math.max(0, ...own.map((m) => m.createdTimestamp).filter((at) => at < quietUntil));
  return ({ id, reactions, thread, createdTimestamp }) =>
    replied.has(id) || createdTimestamp < lastWords || reactions.cache.some((one) => one.me) || (thread !== null && thread.ownerId === me);
}

/**
 * Where something was written since. Discord says so for every channel and open thread
 * when the bot connects, so only those are read. It does not mention DMs, so those are
 * asked for. Guest threads are not looked at.
 */
async function channelsWithNews(client: Client, after: string): Promise<TextBasedChannel[]> {
  const channels = new Map([...client.channels.cache.values()].map((channel) => [channel.id, channel]));
  const unavailable = [...client.guilds.cache.values()].filter((guild) => !guild.available).map((guild) => guild.id);
  if (unavailable.length > 0) {
    log.error("Could not look for missed messages in servers that Discord calls unavailable. Some may stay unanswered", undefined, { unavailable });
  }
  for (const userId of allowedUsers()) {
    try {
      const dm = await patiently(() => client.users.createDM(userId));
      channels.set(dm.id, dm);
    } catch (err) {
      couldNotLook("in a DM", err, { userId });
    }
  }
  // A DM that a profile is for. Discord does not mention those either.
  for (const { places } of Object.values(getAppConfig().profiles)) {
    for (const id of places.map((place) => place.slice("discord:".length))) {
      if (channels.has(id)) continue;
      const channel = await patiently(() => client.channels.fetch(id)).catch((err) => couldNotLook("in a place of a profile", err, { channelId: id }));
      if (channel) channels.set(id, channel);
    }
  }
  return [...channels.values()].filter((channel): channel is TextBasedChannel =>
    channel.isTextBased() && !guestThreadFor(channel.id) &&
    Boolean(channel.lastMessageId) && compareIds(channel.lastMessageId!, after) > 0,
  );
}

async function messagesAfter(channel: TextBasedChannel, after: string): Promise<Message[]> {
  const found: Message[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const from = after;
      const messages = [...(await patiently(() => channel.messages.fetch({ after: from, limit: PAGE, cache: false }))).values()];
      found.push(...messages);
      if (messages.length < PAGE) break;
      after = messages.map((m) => m.id).sort(compareIds).at(-1)!;
    }
  } catch (err) {
    couldNotLook("in a channel", err, { channelId: channel.id });
  }
  return found;
}

/** Mostly the bot may see a place but not read it. Otherwise messages may be lost here. */
function couldNotLook(where: string, err: unknown, about: Record<string, unknown>): void {
  const what = `Could not look for missed messages ${where}`;
  if (isTemporaryError(err)) log.error(`${what}: Discord could not be reached. Some may stay unanswered`, err, about);
  else log.warn(what, { ...about, error: describeError(err) });
}
