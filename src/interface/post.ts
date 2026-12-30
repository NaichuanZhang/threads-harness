// The requests to Discord that post and change what apps say.

import { MessagePayload, REST, Routes } from "discord.js";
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
}

/**
 * discord.js repeats a request up to three times when no answer comes. After that nobody
 * can tell whether one that was refused had gone through before, and each repeat in a
 * forum is another post. So these are sent by a client that does not repeat.
 */
export function posterFor(client: any): Poster {
  let once: REST | undefined;
  const resolved = (channel: any, payload: object) => MessagePayload.create(channel, payload as Payload).resolveBody().resolveFiles();
  return {
    async post(channel, payload, title) {
      once ??= new REST({ ...client.rest.options, retries: 0 }).setToken(client.token);
      const { body, files } = await resolved(channel, payload);
      if (!isForum(channel)) {
        const { id } = (await once.post(Routes.channelMessages(channel.id), { body, files: files ?? undefined })) as { id: string };
        return { id, channelId: channel.id };
      }
      const { id } = (await once.post(Routes.threads(channel.id), { body: { name: title, message: body }, files: files ?? undefined })) as { id: string };
      return { id, channelId: id };
    },
    async edit(channel, { id, channelId }, payload) {
      const { body } = await resolved(channel, payload);
      await client.rest.patch(Routes.channelMessage(channelId, id), { body });
    },
    async openAgain(channelId) {
      await client.rest.patch(Routes.channel(channelId), { body: { archived: false } });
    },
  };
}
