// A Discord message as apps get it: the same from the gateway, where it just happened,
// and from Discord's API, where it is read later. Both send it in one form.

import { MessageFlags, MessageType } from "discord.js";
import { renderEmbed } from "../bot/forwarded.js";
import { roleOf as rankOf, type Role as Rank } from "../shared/access.js";
import { cardText } from "../shared/message-text.js";
import { findPosted } from "./message-store.js";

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
  /** Only from Discord's API. */
  reactions?: { count: number; me?: boolean; emoji: { id?: string | null; name?: string | null } }[];
  /** What the bot sent along with it. Only the gateway tells. */
  nonce?: string | number | null;
}

/** `self`: the bot. */
export type Role = Rank | "self";

export const roleOf = (userId: string, botId: string | undefined): Role => (userId === botId ? "self" : rankOf(userId));

/** Messages, replies, and what an app says to a command. The rest are notices of Discord, such as "started a thread". */
const WRITTEN: readonly number[] = [MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand];

/** What only one person gets to see is nobody else's. And a bot can answer a command with "is thinking" first. */
const NOT_SAID = MessageFlags.Ephemeral | MessageFlags.Loading;

/** Can everybody there see it? */
export const isShown = ({ flags = 0 }: RawMessage): boolean => (flags & NOT_SAID) === 0;
/** Is it something that somebody said to everybody there? */
export const isWritten = (message: RawMessage): boolean => WRITTEN.includes(message.type ?? MessageType.Default) && isShown(message);

/** What Discord says by itself, such as `userJoin` or `threadCreated`. */
function noticeOf({ type = MessageType.Default }: RawMessage): object {
  const name = MessageType[type];
  return WRITTEN.includes(type) ? {} : { notice: name ? name[0]!.toLowerCase() + name.slice(1) : "other" };
}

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
  const { id, author, timestamp, edited_timestamp: edited, mentions = [], message_reference: reference, message_snapshots: forwarded = [], reactions = [] } = message;
  return {
    id,
    ...(timestamp ? { at: new Date(timestamp).toISOString() } : {}),
    ...(edited ? { editedAt: new Date(edited).toISOString() } : {}),
    ...(author ? { author: { id: author.id, name: author.global_name || author.username || author.id, role: roleOf(author.id, botId), bot: author.bot === true } } : {}),
    ...sentBy(message, botId),
    ...noticeOf(message),
    text: textOf(message),
    ...filesOf(message),
    ...(reactions.length > 0 ? { reactions: reactions.map(({ count, me, emoji: { id: own, name } }) => ({ emoji: own ? `${name}:${own}` : (name ?? "?"), count, mine: me === true })) } : {}),
    ...(mentions.length > 0 ? { mentions: mentions.map((one) => one.id) } : {}),
    ...(reference?.message_id && (reference.type ?? REPLY) === REPLY ? { replyTo: reference.message_id } : {}),
    ...(forwarded.length > 0 ? { forwarded: forwarded.map(({ message: inner }) => ({ text: textOf(inner), ...filesOf(inner) })) } : {}),
  };
}
