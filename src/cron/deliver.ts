// Checks a job's channel and posts its text. Apart from src/index.ts, which
// starts the bot when imported, so that it can be tested.

import { ensureThread, sendChunked } from "../shared/discord-utils.js";
import { describeError, isTemporaryError } from "./errors.js";

/** Ask Discord for a job's channel, even when it is cached. Fails when it is gone or there is no connection. */
export async function checkChannel(client: any, channelId: string): Promise<void> {
  const channel = await client.channels.fetch(channelId, { force: true });
  if (!channel) throw new Error(`channel ${channelId} not found`);
}

/** Post a job's text, in a new thread when the channel is a server channel. */
export async function deliverText(
  client: any,
  channelId: string,
  text: string,
  mentionUser?: string,
): Promise<void> {
  const channel = await client.channels.fetch(channelId);
  if (!channel?.send) throw new Error(`cannot send to channel ${channelId}`);

  const fullText = mentionUser ? `<@${mentionUser}> ${text}` : text;
  const target = await ensureThread(
    channel,
    fullText.split("\n")[0].slice(0, 100) || "Cron notification",
    "cron",
  );

  try {
    await sendChunked(target, fullText);
  } catch (err) {
    if (!isTemporaryError(err)) throw err;
    // Discord may have the message, or its first part, although the answer got
    // lost. A plain error, so that the run is not tried again and posted twice.
    throw new Error(`${describeError(err)} while posting; the message may have arrived, so it is not sent again`);
  }
}
