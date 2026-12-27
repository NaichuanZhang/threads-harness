// The little of a Discord channel that a session needs. Real targets are
// discord.js channels; a test can pass a few functions.

export interface SdkChannelTarget {
  id: string;
  send: (content: string) => Promise<unknown>;
  sendTyping?: () => Promise<void>;
  /**
   * Parent channel when this target is a thread. A session is keyed to the
   * thread, but every channel-level command (`/clear`, `/interrupt`) and every
   * channel-level setting lives on the parent — without this link those
   * commands could only find a session when typed inside the thread.
   */
  parentId?: string | null;
  /** Server the channel is in. Discord channel objects already carry it. */
  guildId?: string | null;
  /** The person on the other side of a DM. Discord DM channels already carry it. */
  recipientId?: string | null;
}

/**
 * Send a structured payload through a channel target. Their `send` takes message
 * options too; the interface only promises text so test fakes stay one-liners.
 */
export function sendPayloadTo(target: SdkChannelTarget, payload: unknown): Promise<unknown> {
  const send = target.send as unknown as (payload: unknown) => Promise<unknown>;
  return send.call(target, payload);
}

export async function editPayload(message: unknown, payload: unknown): Promise<unknown> {
  const edit = (message as { edit?: (payload: unknown) => Promise<unknown> } | null)?.edit;
  if (typeof edit !== "function") throw new Error("sent message is not editable");
  return edit.call(message, payload);
}
