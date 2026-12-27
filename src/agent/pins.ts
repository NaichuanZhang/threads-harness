// Pinning a message (pin_message tool).

import type { Client } from "discord.js";
import { needing } from "./discord-errors.js";

export async function pinMessage(client: Pick<Client, "channels">, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const channelId = String(input.channel_id ?? "");
  const messageId = String(input.message_id ?? "");
  const unpin = input.unpin === true;
  const channel: any = await client.channels.fetch(channelId);
  if (!channel?.messages) return { error: `Channel ${channelId} not found or not a text channel` };
  await needing("Pin Messages", () => (unpin ? channel.messages.unpin(messageId) : channel.messages.pin(messageId)));
  return { success: true, channel_id: channelId, message_id: messageId, pinned: !unpin };
}
