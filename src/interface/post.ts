// The requests to Discord that post and change what apps say, and make their threads and channels.

import { ChannelType, MessagePayload, REST, Routes } from "discord.js";
import { isForum } from "../shared/discord-utils.js";

type Payload = Parameters<typeof MessagePayload.create>[1];

/** Where a new message is. `id`: of the message, and of the post when the place is a forum. */
export interface Posted {
  id: string;
  channelId: string;
}

export interface Poster {
  /** One request, once. `title`: of the post, in a forum. */
  post(channel: any, payload: object, title: string | undefined): Promise<Posted>;
  /** Doing it twice changes nothing, so this may be repeated. */
  edit(channel: any, at: Posted, payload: object): Promise<void>;
  openAgain(channelId: string): Promise<void>;
  /** A thread without a message above it. One request, once. */
  makeThread(channel: any, name: string): Promise<{ id: string }>;
  /** A text channel. One request, once. */
  makeChannel(server: string, channel: { name: string; topic?: string; categoryId?: string }): Promise<{ id: string }>;
  /** Opens a closed thread, which cannot be changed. Discord allows two new names in ten minutes. Then this throws instead of waiting (`retryAfter`). */
  rename(threadId: string, name: string): Promise<void>;
}

const THREAD_IS_ARCHIVED = 50083;

/** discord.js ends a request after 15 seconds, the time for sending it included. On a slow line one big file takes longer. */
const SLOWEST_BYTES_PER_S = 100 * 1024;
const timeToSend = (files: readonly { data: unknown }[]): number =>
  Math.ceil((files.reduce((sum, { data }) => sum + Buffer.byteLength(data as Buffer), 0) / SLOWEST_BYTES_PER_S) * 1000);

/** The longest that Discord keeps a thread in the list after its last message: a week. */
export const LONGEST_OPEN_MIN = 7 * 24 * 60;

/**
 * discord.js repeats a request up to three times when no answer comes. After that nobody
 * can tell whether one that was refused had gone through before, and each repeat in a
 * forum is another post. So these are sent by a client that does not repeat.
 */
export function posterFor(client: any): Poster {
  let once: REST | undefined;
  let now: REST | undefined;
  const resolved = (channel: any, payload: object) => MessagePayload.create(channel, payload as Payload).resolveBody().resolveFiles();
  return {
    async post(channel, payload, title) {
      once ??= new REST({ ...client.rest.options, retries: 0 }).setToken(client.token);
      const { body, files } = await resolved(channel, payload);
      const rest = files?.length ? new REST({ ...client.rest.options, retries: 0, timeout: client.rest.options.timeout + timeToSend(files) }).setToken(client.token) : once;
      if (!isForum(channel)) {
        const { id } = (await rest.post(Routes.channelMessages(channel.id), { body, files: files ?? undefined })) as { id: string };
        return { id, channelId: channel.id };
      }
      const { id } = (await rest.post(Routes.threads(channel.id), { body: { name: title, message: body }, files: files ?? undefined })) as { id: string };
      return { id, channelId: id };
    },
    async edit(channel, { id, channelId }, payload) {
      const { body } = await resolved(channel, payload);
      await client.rest.patch(Routes.channelMessage(channelId, id), { body });
    },
    async makeThread(channel, name) {
      once ??= new REST({ ...client.rest.options, retries: 0 }).setToken(client.token);
      const type = channel.type === ChannelType.GuildAnnouncement ? ChannelType.AnnouncementThread : ChannelType.PublicThread;
      return (await once.post(Routes.threads(channel.id), { body: { name, type, auto_archive_duration: LONGEST_OPEN_MIN } })) as { id: string };
    },
    async makeChannel(server, { name, topic, categoryId }) {
      once ??= new REST({ ...client.rest.options, retries: 0 }).setToken(client.token);
      return (await once.post(Routes.guildChannels(server), { body: { name, type: ChannelType.GuildText, topic, parent_id: categoryId } })) as { id: string };
    },
    async rename(threadId, name) {
      now ??= new REST({ ...client.rest.options, rejectOnRateLimit: () => true }).setToken(client.token);
      const change = (body: object) => now!.patch(Routes.channel(threadId), { body });
      await change({ name }).catch((err: { code?: unknown }) => {
        if (err.code !== THREAD_IS_ARCHIVED) throw err;
        return change({ name, archived: false });
      });
    },
    async openAgain(channelId) {
      await client.rest.patch(Routes.channel(channelId), { body: { archived: false } });
    },
  };
}
