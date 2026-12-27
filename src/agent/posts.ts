// Text the bot posts: a message or a reply (send_message), and a new thread or forum post (create_thread).

import { ChannelFlags, ChannelType, MessageFlags, type Client } from "discord.js";
import { registerBotThread } from "../bot/messages.js";
import { ensureThread, generateThreadName, isGuildTextChannel, MAX_THREAD_NAME_LENGTH, sendChunked, splitMessage } from "../shared/discord-utils.js";

type Result = Record<string, unknown>;

/** Discord's limit for the tags of one forum post. */
const MAX_TAGS = 5;

const isForum = (channel: any): boolean => channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia;

export async function sendText(client: Pick<Client, "channels">, input: Result): Promise<Result> {
  const channelId = String(input.channel_id ?? "");
  const text = String(input.text ?? "");
  const replyTo = input.reply_to ? String(input.reply_to) : undefined;
  const channel: any = await client.channels.fetch(channelId);
  if (channel && isForum(channel)) return { error: `Channel ${channelId} is a forum. Use create_thread to post in it` };
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  // What the bot has to say in a channel goes into a thread there: that of the message it answers, or a new one.
  const inChannel = isGuildTextChannel(channel);
  const name = generateThreadName(text);
  const target = !inChannel ? channel : replyTo ? await threadOn(channel, replyTo, name) : await ensureThread(channel, name, "agent");

  const quoted = inChannel ? undefined : replyTo;
  const flags = input.silent === true ? MessageFlags.SuppressNotifications : undefined;
  let isFirst = true;
  const sent = await sendChunked(
    {
      send: (content) => {
        const reply = isFirst && quoted ? { messageReference: quoted, failIfNotExists: true } : undefined;
        isFirst = false;
        return target.send({ content, ...(flags ? { flags } : {}), ...(reply ? { reply } : {}) });
      },
    },
    text,
  );
  return {
    success: true,
    message_id: sent.id,
    channel_id: target.id ?? channelId,
    ...(inChannel ? { thread_id: target.id, parent_channel_id: channelId } : {}),
  };
}

/** The thread on a message of a channel. It has the id of the message, and there can only be one. */
async function threadOn(channel: any, messageId: string, name: string): Promise<any> {
  // Asked for each time: what the bot remembers of the message can be old.
  const existing = await channel.threads.fetch(messageId).catch(() => null);
  if (existing) return existing;
  const message = await channel.messages.fetch(messageId);
  const thread = await message.startThread({ name });
  registerBotThread(thread.id);
  return thread;
}

export async function openThread(client: Pick<Client, "channels">, input: Result): Promise<Result> {
  const channelId = String(input.channel_id ?? "");
  const name = String(input.name ?? "").slice(0, MAX_THREAD_NAME_LENGTH);
  const message = input.message ? String(input.message) : undefined;
  const channel: any = await client.channels.fetch(channelId);
  if (!channel?.threads) return { error: `Channel ${channelId} not found or doesn't support threads` };

  if (!isForum(channel)) {
    if (tagNames(input).length > 0) return { error: "Only posts in a forum have tags" };
    const thread = await channel.threads.create({ name, type: ChannelType.PublicThread });
    registerBotThread(thread.id);
    if (message) await sendChunked(thread, message);
    return opened(thread, channelId);
  }

  if (!message) return { error: "A forum post needs a message" };
  const tags = readTags(channel, tagNames(input));
  if ("error" in tags) return tags;
  const [first, ...rest] = splitMessage(message);
  const thread = await channel.threads.create({ name, message: { content: first }, appliedTags: tags.ids });
  registerBotThread(thread.id);
  for (const part of rest) await thread.send(part);
  return opened(thread, channelId);
}

const opened = (thread: any, channelId: string): Result => ({
  success: true,
  thread_id: thread.id,
  thread_name: thread.name,
  parent_channel_id: channelId,
});

const tagNames = (input: Result): string[] => (Array.isArray(input.tags) ? input.tags.map(String) : []);

function readTags(forum: any, names: string[]): { ids: string[] } | { error: string } {
  const known: { id: string; name: string }[] = forum.availableTags ?? [];
  const list = known.map((tag) => tag.name).join(", ") || "none";
  if (names.length > MAX_TAGS) return { error: `A forum post can have ${MAX_TAGS} tags at most` };
  if (names.length === 0 && forum.flags?.has(ChannelFlags.RequireTag)) return { error: `This forum wants a tag on every post. Its tags: ${list}` };

  const found = names.map((name) => known.find((tag) => tag.name.toLowerCase() === name.trim().toLowerCase()));
  const unknown = names.filter((_, i) => !found[i]);
  if (unknown.length > 0) return { error: `No such tag here: ${unknown.join(", ")}. The tags of this forum: ${list}` };
  return { ids: [...new Set(found.map((tag) => tag!.id))] };
}
