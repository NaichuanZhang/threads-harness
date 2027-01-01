// ---------------------------------------------------------------------------
// Forking a thread: `/fork`, and a message that ends with `. fork`
//
// Opens a thread that starts with a copy of the conversation, next to the original or
// in another channel. The original is only read, so it can be idle or in the middle of
// a turn. What travels along is in sdk/fork.ts.
// ---------------------------------------------------------------------------

import { ChannelType, type Channel, type GuildMember, type Message, type TextChannel, type ThreadChannel } from "discord.js";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import type { SideSession } from "../db/side-sessions.js";
import { createLogger } from "../logging/logger.js";
import { getProvider, PROVIDERS } from "../providers/registry.js";
import { isSideAnswering } from "../sdk/btw.js";
import { dropCurrent, withServer } from "../sdk/conversations.js";
import {
  forkSettings,
  isSdkSessionBusy,
  loadSdkSessionId,
  plannedAgent,
  sdkSessionDir,
  seedForkNotes,
  storedProvider,
  storedServer,
  type ForkOrigin,
  type SdkChannelTarget,
} from "../sdk/index.js";
import { checkProject, readProject } from "../sdk/project.js";
import { describeWorkDir, forkWorkDir, readWorkDir, withoutPaths, withWorkDir } from "../sdk/work-dir.js";
import { contextOf, settingsKeptWith } from "../sdk/context.js";
import { contextAt, profileAt } from "../shared/config.js";
import { getModelServer, hideAddress } from "../shared/local-model.js";
import { markThreadForTitle } from "../shared/thread-title.js";
import { dispatchToSdkSession, generateThreadName, registerBotThread } from "./messages.js";
import { whyNoThreads } from "./thread-target.js";

const log = createLogger("bot");

/** What is shown of the first message, so that the line around it still fits. */
const MAX_SHOWN_CHARS = 1700;

/** A copy of a side question was told only to answer it. */
const NOT_ASIDE_ANY_MORE =
  "(This side question goes on as a thread of its own. What you were told about only answering it no longer applies.)\n\n";

export const NO_FORK_HERE = "Forking works inside a thread of a server text channel.";
export const NOTHING_TO_FORK = "There is no conversation here to fork yet.";

/** What `/fork` got as its first message. A `-` or a dot means that somebody wants to write it in the new thread. */
export function firstMessage(typed: string | null): string {
  const text = typed?.trim() ?? "";
  return /^[-–—.]$/.test(text) ? "" : text;
}

/** The channel a fork of this thread goes in when nobody names one. Null where there is no forking. */
export function forkParent(channel: Channel | null): TextChannel | null {
  const parent = channel?.isThread() ? channel.parent : null;
  return parent?.type === ChannelType.GuildText ? parent : null;
}

/** Why a copy of this thread cannot go to the channel somebody chose. Undefined: it can. */
export function whyNotTo(
  to: { id: string; type: ChannelType; guildId: string },
  { source, person, me }: { source: ThreadChannel; person: GuildMember; me: GuildMember | null },
): string | undefined {
  // Whoever is on the other server could then ask for what was said on this one.
  if (to.guildId !== source.guildId) return "A thread can only be forked into a channel of this Discord server.";
  if (to.type !== ChannelType.GuildText) return `<#${to.id}> is no text channel, so a fork cannot go there.`;
  const theirs = contextAt({ channelId: to.id, guildId: to.guildId })?.name;
  if (theirs && to.id !== source.parentId && theirs !== contextOf({ channelId: source.id, parentId: source.parentId, guildId: source.guildId })?.name) return `<#${to.id}> is kept apart from this thread (\`contexts\` in the config), so a fork cannot go there.`;
  const creates = source.type === ChannelType.PrivateThread ? "CreatePrivateThreads" : "CreatePublicThreads";
  return whyNoThreads(to as TextChannel, { person, me }, { person: ["SendMessagesInThreads"], bot: [creates] });
}

/** Is there a conversation to copy? */
export const canFork = (threadId: string, from?: SideSession): boolean =>
  from ? from.sdkSessionId !== null : loadSdkSessionId(threadId) !== undefined;

export interface ForkRequest {
  source: ThreadChannel;
  /** The channel the new thread goes in. */
  to: TextChannel;
  /** Copy this side question instead of the thread's own conversation. */
  from?: SideSession;
  /** The first message in the new thread. Empty: it waits for one. */
  prompt: string;
  /** With what belongs to it, such as files. Only the prompt is shown. */
  text?: string;
  attachmentNames?: readonly string[];
  user: { id: string; name: string };
}

/** Which conversation is copied: who has it, and the settings that belong to it. */
function original({ source, from }: ForkRequest) {
  const settings = getChannelConfig(source.id)?.settings;
  if (!from) {
    return {
      provider: storedProvider(source.id) ?? PROVIDERS[0],
      serverName: storedServer(source.id),
      sdkSessionId: loadSdkSessionId(source.id),
      midTurn: isSdkSessionBusy(source.id),
      settings,
    };
  }
  const { provider, server, model, instructionsHash, sdkSessionId } = from;
  return {
    provider: getProvider(provider),
    serverName: server ?? undefined,
    sdkSessionId: sdkSessionId ?? undefined,
    midTurn: isSideAnswering(from.id),
    settings: {
      ...dropCurrent(settings),
      provider,
      server: server ?? false,
      ...(model ? { model } : {}),
      ...(instructionsHash ? { instructionsHash } : {}),
      ...(from?.profile ? { profile: from.profile } : {}),
    },
  };
}

export async function forkThread(request: ForkRequest): Promise<{ thread: ThreadChannel; midTurn: boolean }> {
  const { source, to, from, prompt, text = prompt, attachmentNames = [], user } = request;
  const { provider, serverName, sdkSessionId, midTurn, settings } = original(request);
  if (!sdkSessionId) throw new Error(NOTHING_TO_FORK);
  const profile = profileAt(source.id, source.parentId);
  // The new thread has the channel's, and what an agent read with one is not for another.
  if (profile?.name !== profileAt(to.id)?.name) throw new Error("this thread and a new one there do not have the same profile");
  const server = serverName ? getModelServer(serverName) : undefined;
  // A profile works in its own folder, whatever the thread had before.
  const work = profile ? undefined : readWorkDir(settings);
  // Not `to`: that is where the copy goes, and the original's files are under its own channel.
  const { parentId } = source;
  const moved = to.id !== parentId;
  const origin: ForkOrigin = { channelId: source.id, parentId, ...(work ? { dir: work.dir } : {}), ...(moved ? { moved } : {}), midTurn };
  // Both first, so that a fork that cannot work leaves no empty thread.
  const project = moved && !profileAt(to.id) ? readProject(getChannelConfig(to.id)?.settings) : undefined;
  if (project) {
    await checkProject(project).catch((err: unknown) => {
      throw new Error(`the project of <#${to.id}> cannot be used. ${withoutPaths(err instanceof Error ? err.message : String(err))}`);
    });
  }
  const copy = await provider.fork(sdkSessionId, work?.dir ?? sdkSessionDir(source.id, parentId), server).catch((err: unknown) => {
    // Shown in the channel, and an agent can quote what it was given.
    throw server && err instanceof Error ? new Error(hideAddress(err.message, server)) : err;
  });

  // No starter message in the channel: a fork of a private thread is private
  // too, and its prompt must not show up there.
  const thread = (await to.threads.create({
    name: generateThreadName(prompt || `Fork of ${source.name}`, user.name),
    autoArchiveDuration: 10080,
    type: source.type === ChannelType.PrivateThread ? ChannelType.PrivateThread : ChannelType.PublicThread,
  })) as ThreadChannel;
  registerBotThread(thread.id);
  const ownWork = await forkWorkDir(work, { channelId: thread.id, parentId: to.id }, project);
  // Another channel can be on another model server, and must not take the conversation there.
  const kept = moved ? withServer(settings, plannedAgent(source.id, parentId).server ?? false) : settings;
  setChannelConfig(thread.id, {
    guildId: source.guildId,
    // So a /clear in the channel reaches it before its first turn.
    parentId: to.id,
    systemPrompt: getChannelConfig(source.id)?.systemPrompt,
    settings: { ...withWorkDir(forkSettings(kept, copy, origin), ownWork), ...settingsKeptWith({ channelId: source.id, parentId: source.parentId, guildId: source.guildId }) },
  });
  seedForkNotes(origin, { channelId: thread.id, parentId: to.id, name: thread.name });
  await thread.members.add(user.id).catch((err) => log.warn("Could not add somebody to a fork", { threadId: thread.id, error: String(err) }));

  const shown = prompt.length > MAX_SHOWN_CHARS ? `${prompt.slice(0, MAX_SHOWN_CHARS)}…` : prompt;
  const opener = await thread.send({
    content:
      `🍴 Forked from <#${source.id}> with its conversation so far. The two are separate from here.` +
      // A worktree is announced when it is made.
      (moved && ownWork && !ownWork.worktree ? `\n-# 📁 ${describeWorkDir(ownWork)}` : "") +
      (prompt ? `\n**${user.name}**: ${shown}` : ""),
    allowedMentions: { parse: [] },
  });

  if (text) {
    markThreadForTitle({ threadId: thread.id, parentId: to.id, guildId: source.guildId, name: thread.name, ask: text });
    await dispatchToSdkSession({
      target: thread as unknown as SdkChannelTarget,
      replyTarget: thread,
      text: from ? NOT_ASIDE_ANY_MORE + text : text,
      userId: user.id,
      userName: user.name,
      sessionThreadId: thread.id,
      channelId: to.id,
      guildId: source.guildId,
      isDM: false,
      channelName: to.name,
      discordMessageId: opener.id,
      attachmentNames,
    });
  }
  return { thread, midTurn };
}

/** A message that ends with `. fork`. Says in the thread where it went, or why not. */
export async function forkFromMessage(
  message: Message,
  said: Pick<ForkRequest, "from" | "prompt" | "text" | "attachmentNames">,
): Promise<void> {
  const source = message.channel;
  const to = forkParent(source);
  if (!source.isThread() || !to) {
    await message.reply(NO_FORK_HERE);
    return;
  }
  try {
    const name = message.author.displayName ?? message.author.username;
    const { thread } = await forkThread({ ...said, source, to, user: { id: message.author.id, name } });
    await message.reply({ content: `-# 🍴 Forked into <#${thread.id}>.`, allowedMentions: { repliedUser: false } });
  } catch (err) {
    log.error("Could not fork a thread", err, { channelId: source.id });
    await message.reply(`Couldn't fork this thread: ${withoutPaths(err instanceof Error ? err.message : String(err))}`);
  }
}
