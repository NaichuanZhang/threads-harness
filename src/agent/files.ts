// Sending a file from disk (send_file tool), or a recording as a voice message.

import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { AttachmentBuilder, MessageFlags, type Client } from "discord.js";
import { makeVoiceMessage } from "../audio/voice-message.js";
import { formatFileSize, generateThreadName, postIn, uploadLimitBytes } from "../shared/discord-utils.js";
import { needing } from "./discord-errors.js";

type Result = Record<string, unknown>;
type Upload = { path: string; name: string; payload: object };

export async function sendFile(client: Pick<Client, "channels">, input: Result): Promise<Result> {
  const channelId = String(input.channel_id ?? "");
  const source = String(input.file_path ?? "");
  const text = input.message ? String(input.message) : undefined;
  const isVoice = input.voice === true;
  if (isVoice && text) return { error: "A voice message has no text. Send that with send_message" };
  if (!existsSync(source)) return { error: `File not found: ${source}` };
  const channel: any = await client.channels.fetch(channelId);
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  if (!isVoice) {
    const name = input.filename ? String(input.filename) : undefined;
    const payload = { files: [{ attachment: source, ...(name ? { name } : {}) }], ...(text ? { content: text } : {}) };
    return upload(channel, { path: source, name: name ?? basename(source), payload }, text);
  }

  const { file, seconds, waveform, cleanUp } = await makeVoiceMessage(source);
  try {
    const attachment = new AttachmentBuilder(file, { name: basename(file) }).setDuration(seconds).setWaveform(waveform);
    const payload = { files: [attachment], flags: MessageFlags.IsVoiceMessage };
    return await needing("Send Voice Messages", () => upload(channel, { path: file, name: basename(file), payload }));
  } finally {
    await cleanUp();
  }
}

async function upload(channel: any, { path, name, payload }: Upload, text?: string): Promise<Result> {
  const { size } = statSync(path);
  const limit = uploadLimitBytes(channel);
  if (size > limit) return { error: `File too large (${formatFileSize(size)}). Discord takes ${formatFileSize(limit)} here.` };

  const { sent, place } = await postIn(channel, generateThreadName(text ?? name, `File: ${name}`), "agent:send_file", payload);
  return {
    success: true,
    message_id: sent.id,
    ...place,
    filename: sent.attachments?.first()?.name ?? name,
    size: formatFileSize(size),
    size_bytes: size,
  };
}
