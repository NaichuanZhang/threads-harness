// A Discord message as apps get it: the same from the gateway, where it just happened,
// and from Discord's API, where it is read later. Both send it in one form.

import { isUserAllowed } from "../shared/access.js";
import { findPosted } from "./message-store.js";
import { getAppConfig } from "../shared/config.js";
import { MessageFlags, MessageType } from "discord.js";
import { renderEmbed } from "../bot/forwarded.js";
import { cardText } from "../shared/message-text.js";

/** What a message says. A forwarded one has nothing else. */
interface RawText {
  content?: string;
  embeds?: Parameters<typeof renderEmbed>[0][];
  components?: unknown[];
  attachments?: { filename: string; url: string; size: number; content_type?: string }[];
}

/** What Discord sends of a message. After an edit some of it can be missing. */
export interface RawMessage extends RawText {
  id: string;
  channel_id: string;
  guild_id?: string;
  type?: number;
  flags?: number;
  timestamp?: string;
  edited_timestamp?: string | null;
  author?: { id: string; username?: string; global_name?: string | null; bot?: boolean };
  mentions?: { id: string }[];
  message_reference?: { message_id?: string; type?: number };
  message_snapshots?: { message: RawText }[];
  /** What the bot sent along with it. Only the gateway tells. */
  nonce?: string | number | null;
}

/**
 * Who somebody is to this bot, from the id and never from the name.
 *
 * self      the bot
 * operator  who runs it
 * allowed   may use it like the operator
 * outsider  anybody else, other bots included
 */
export type Role = "self" | "operator" | "allowed" | "outsider";

export function roleOf(userId: string, botId: string | undefined): Role {
  if (userId === botId) return "self";
  if (userId === getAppConfig().discord.operatorUserId) return "operator";
  return isUserAllowed(userId) ? "allowed" : "outsider";
}

/** Messages, replies, and what an app says to a command. The rest are notices of Discord, such as "started a thread". */
const WRITTEN: readonly number[] = [MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand];

/** What only one person gets to see is nobody else's. And a bot can answer a command with "is thinking" first. */
const NOT_SAID = MessageFlags.Ephemeral | MessageFlags.Loading;

/** Is it something that somebody said to everybody there? */
export const isWritten = ({ type = MessageType.Default, flags = 0 }: RawMessage): boolean => WRITTEN.includes(type) && (flags & NOT_SAID) === 0;

const REPLY = 0;

/** Beside text an embed is mostly the preview of a link in it. */
function textOf({ content, embeds = [], components = [] }: RawText): string {
  return content?.trim() ? content : [...embeds.map(renderEmbed), cardText(components)].filter(Boolean).join("\n");
}

const filesOf = ({ attachments = [] }: RawText): object =>
  attachments.length === 0
    ? {}
    : { files: attachments.map(({ filename, url, size, content_type: type }) => ({ name: filename, url, bytes: size, ...(type ? { type } : {}) })) };

/** The bot has one account for all that it posts: what an agent says, and what apps do. */
function sentBy({ id, author }: RawMessage, botId: string | undefined): object {
  const posted = author !== undefined && author.id === botId ? findPosted(id) : undefined;
  return posted ? { sentBy: { app: posted.app, id: posted.id } } : {};
}

export function viewOf(message: RawMessage, botId: string | undefined): object {
  const { id, author, timestamp, edited_timestamp: edited, mentions = [], message_reference: reference, message_snapshots: forwarded = [] } = message;
  return {
    id,
    ...(timestamp ? { at: new Date(timestamp).toISOString() } : {}),
    ...(edited ? { editedAt: new Date(edited).toISOString() } : {}),
    ...(author ? { author: { id: author.id, name: author.global_name || author.username || author.id, role: roleOf(author.id, botId), bot: author.bot === true } } : {}),
    ...sentBy(message, botId),
    text: textOf(message),
    ...filesOf(message),
    ...(mentions.length > 0 ? { mentions: mentions.map((one) => one.id) } : {}),
    ...(reference?.message_id && (reference.type ?? REPLY) === REPLY ? { replyTo: reference.message_id } : {}),
    ...(forwarded.length > 0 ? { forwarded: forwarded.map(({ message: inner }) => ({ text: textOf(inner), ...filesOf(inner) })) } : {}),
  };
}
