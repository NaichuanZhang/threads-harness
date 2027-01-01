// Opens a thread for a task that did not come as a message: /thread, and a voice call.

import type { Attachment, TextChannel, ThreadChannel } from "discord.js";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { formatAttachmentBlock, saveSdkAttachments } from "../sdk/attachments.js";
import type { SdkChannelTarget } from "../sdk/index.js";
import { sdkSessionInboxDir } from "../sdk/session-dirs.js";
import { setTuning } from "../sdk/tuning.js";
import { applyThreadModelChoice, type ThreadModelChoice } from "../shared/thread-model.js";
import { markThreadForTitle } from "../shared/thread-title.js";
import { dispatchToSdkSession, generateThreadName, registerBotThread } from "./messages.js";

export interface ThreadRequest {
  channel: TextChannel;
  prompt: string;
  userId: string;
  userName: string;
  /** Shown behind the name: the model, or where the task came from. */
  note: string;
  choice?: ThreadModelChoice;
  effort?: string;
  file?: Attachment | null;
}

export async function openThread(request: ThreadRequest): Promise<ThreadChannel> {
  const { channel, prompt, userId, userName, note, choice, effort, file } = request;
  const guildId = channel.guildId;
  // There is no message to thread on, so the opener is posted by the bot,
  // attributed to the user. Mentions are inert.
  const shown = prompt.length > 1800 ? `${prompt.slice(0, 1800)}…` : prompt;
  const starter = await channel.send({ content: `**${userName}** (${note}): ${shown}`, allowedMentions: { parse: [] } });
  const thread = await starter.startThread({ name: generateThreadName(prompt, userName), autoArchiveDuration: 10080 });
  registerBotThread(thread.id);
  const { settings } = getChannelConfig(thread.id) ?? {};
  setChannelConfig(thread.id, { guildId, settings: choice ? applyThreadModelChoice(settings, choice) : settings });
  if (effort) setTuning("effort", effort, { channelId: thread.id, guildId });
  markThreadForTitle({ threadId: thread.id, parentId: channel.id, guildId, name: thread.name, ask: prompt });

  let text = prompt;
  if (file) {
    const result = await saveSdkAttachments(
      starter.id,
      [{ name: file.name, url: file.url, size: file.size, contentType: file.contentType }],
      { inboxDir: sdkSessionInboxDir(thread.id, channel.id) },
    );
    const block = formatAttachmentBlock(result);
    if (block) text = `${text}\n${block}`;
  }

  await dispatchToSdkSession({
    target: thread as unknown as SdkChannelTarget,
    replyTarget: thread,
    text,
    userId,
    userName,
    sessionThreadId: thread.id,
    channelId: channel.id,
    guildId,
    isDM: false,
    channelName: channel.name,
    discordMessageId: starter.id,
    attachmentNames: file ? [file.name] : [],
  });
  return thread;
}
