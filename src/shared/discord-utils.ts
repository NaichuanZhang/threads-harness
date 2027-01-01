// ---------------------------------------------------------------------------
// Shared Discord utility functions — thread creation, channel type checks,
// message splitting
// ---------------------------------------------------------------------------

import { ChannelType } from "discord.js";
import { registerBotThread } from "../bot/messages.js";

// ---------------------------------------------------------------------------
// Channel type constants (discord.js ChannelType enum values)
// ---------------------------------------------------------------------------

/** ChannelType.GuildText = 0 */
const GUILD_TEXT = 0;
/** ChannelType.GuildAnnouncement = 5 */
const GUILD_ANNOUNCEMENT = 5;

/** Discord's max thread name length. */
export const MAX_THREAD_NAME_LENGTH = 100;

/** Discord's max message length (2000 characters). */
export const DISCORD_MAX_LENGTH = 2000;

// ---------------------------------------------------------------------------
// Channel type helpers
// ---------------------------------------------------------------------------

/**
 * Check if a channel is a guild text channel (not a thread, not a DM).
 * These channels require messages to be sent inside threads per the
 * thread-only policy.
 */
export function isGuildTextChannel(channel: any): boolean {
  return channel.type === GUILD_TEXT || channel.type === GUILD_ANNOUNCEMENT;
}

// ---------------------------------------------------------------------------
// Message splitting
// ---------------------------------------------------------------------------

/**
 * Split a long message into chunks that fit within Discord's 2000-char limit.
 * Tries to split at newline boundaries, then spaces, then hard-splits as a
 * last resort.
 */
export function splitMessage(text: string): string[] {
  if (text.length <= DISCORD_MAX_LENGTH) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= DISCORD_MAX_LENGTH) {
      chunks.push(remaining);
      break;
    }

    // Try to split at a newline boundary within the limit
    let splitIndex = remaining.lastIndexOf("\n", DISCORD_MAX_LENGTH);
    if (splitIndex <= 0) {
      // Fall back to splitting at a space
      splitIndex = remaining.lastIndexOf(" ", DISCORD_MAX_LENGTH);
    }
    if (splitIndex <= 0) {
      // Hard split at the limit
      splitIndex = DISCORD_MAX_LENGTH;
    }

    chunks.push(remaining.slice(0, splitIndex));
    remaining = remaining.slice(splitIndex).trimStart();
  }

  return chunks;
}

/**
 * Send a potentially-long text message to a Discord channel, automatically
 * splitting into multiple messages if it exceeds 2000 characters.
 *
 * @param target  Any object with a `.send(text)` method (channel or thread).
 * @param text    The full message text.
 * @returns The last sent message object (useful for getting the message ID).
 */
export async function sendChunked(
  target: { send: (content: string) => Promise<any> },
  text: string,
): Promise<any> {
  const chunks = splitMessage(text);
  let lastSent: any;
  for (const chunk of chunks) {
    lastSent = await target.send(chunk);
  }
  return lastSent;
}

// ---------------------------------------------------------------------------
// Thread creation
// ---------------------------------------------------------------------------

/**
 * Create a public thread in a guild text channel and register it as
 * bot-created so the bot responds without @mentions.
 *
 * If the channel is not a guild text channel (e.g. already a thread, a DM,
 * or a voice channel), returns the channel unchanged.
 *
 * @param channel  The Discord channel object.
 * @param threadName  Desired thread name (will be truncated to 100 chars).
 * @param source  Label for log messages (e.g. "agent", "cron").
 * @returns The thread channel to send messages in (or the original channel).
 */
export async function ensureThread(
  channel: any,
  threadName: string,
  source: string,
): Promise<any> {
  if (!isGuildTextChannel(channel)) return channel;

  const name = threadName.slice(0, MAX_THREAD_NAME_LENGTH);
  console.log(
    `[${source}] Auto-creating thread "${name}" in channel ${channel.id} (enforcing thread-only policy)`,
  );

  const thread = await channel.threads.create({
    name,
    // ChannelType.PublicThread = 11
    type: 11,
  });

  registerBotThread(thread.id);
  return thread;
}

/** It has posts and no messages of its own. */
export const isForum = ({ type }: { type: ChannelType }): boolean => type === ChannelType.GuildForum || type === ChannelType.GuildMedia;

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

const MIB = 1024 * 1024;
const UPLOAD_LIMIT_MIB = 20;
/** By boost level of the server. */
const BOOSTED_UPLOAD_LIMIT_MIB: Record<number, number> = { 2: 50, 3: 100 };

/** How large a file may be here. */
export function uploadLimitBytes(channel: { guild?: { premiumTier?: number } | null }): number {
  return (BOOSTED_UPLOAD_LIMIT_MIB[channel.guild?.premiumTier ?? 0] ?? UPLOAD_LIMIT_MIB) * MIB;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MIB).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Thread name generation
// ---------------------------------------------------------------------------

/**
 * Posts in a channel or thread. In a server's text channel that opens a thread, which
 * goes again when Discord refuses the message: nobody needs one with nothing in it.
 */
export async function postIn(channel: any, threadName: string, source: string, payload: object): Promise<{ sent: any; place: Record<string, string> }> {
  if (!isGuildTextChannel(channel)) return { sent: await channel.send(payload), place: { channel_id: channel.id } };
  const thread = await ensureThread(channel, threadName, source);
  try {
    return { sent: await thread.send(payload), place: { channel_id: thread.id, thread_id: thread.id, parent_channel_id: channel.id } };
  } catch (err) {
    await thread.delete().catch(() => {});
    throw err;
  }
}

/**
 * Generate a short thread name from a text string.
 * Takes the first line, falls back to a default if too short,
 * and truncates with ellipsis if too long.
 */
export function generateThreadName(text: string, fallback = "Bot message"): string {
  // Take the first line, trimmed
  let name = text.split("\n")[0].trim();

  // If too short or empty, use the fallback
  if (!name || name.length < 3) {
    name = fallback;
  }

  // Truncate with ellipsis
  if (name.length > MAX_THREAD_NAME_LENGTH - 1) {
    name = name.slice(0, MAX_THREAD_NAME_LENGTH - 1) + "…";
  }

  return name;
}

/** Order for Discord ids, oldest first. They are numbers too large for `Number`. */
export function compareIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}
