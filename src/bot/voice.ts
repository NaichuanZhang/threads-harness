// The bot in voice channels. It comes when the operator joins one, follows them, and
// leaves with them. /voice does the same by hand, for everybody who may use the bot.

import { ChannelType, type ChatInputCommandInteraction, type Client, type Guild, type VoiceState } from "discord.js";
import { answersIn, guestThreadFor } from "../shared/access.js";
import { getAppConfig } from "../shared/config.js";
import { isRestarting } from "../restart.js";
import { callIn, isJoining, startCall } from "../voice/call.js";
import { bosonKey } from "../voice/key.js";
import { Secretary } from "./voice-secretary.js";

const channelOf = (guild: Guild, userId: string) => guild.voiceStates.cache.get(userId)?.channel ?? null;

/** Come to where this person is. Throws with a reason that can be shown. */
async function join(guild: Guild, userId: string, usualChannelId?: string | null): Promise<string> {
  const apiKey = bosonKey();
  if (!apiKey) throw new Error("voice calls are not set up on this bot. Its operator can do that with `/voice setup`");
  const channel = channelOf(guild, userId);
  if (!channel) throw new Error("join a voice channel first");
  if (!channel.permissionsFor(guild.members.me ?? guild.client.user!)?.has(["ViewChannel", "Connect", "Speak"])) {
    throw new Error(`I need the permissions View Channel, Connect and Speak in <#${channel.id}>`);
  }
  const secretary = new Secretary({ channel, member: await guild.members.fetch(userId), usualChannelId });
  let stopWatching = () => {};
  const call = await startCall({
    channel,
    userId,
    apiKey,
    prepare: () => secretary.prepare(),
    onToolCall: (name, args) => secretary.run(name, args),
    onSpeechStarted: () => secretary.personSpeaks(),
    onHeard: (since) => secretary.botWasHeard(since),
    onOver: (reason) => {
      stopWatching();
      if (reason) void channel.send(`-# 🔇 The voice call ended: ${reason}.`).catch(() => {});
    },
  });
  stopWatching = secretary.watch((text) => call.tell(text), (tools) => call.useTools(tools));

  // They may have moved on while the bot was joining.
  const now = channelOf(guild, userId);
  if (now?.id === channel.id) return channel.id;
  call.end();
  return join(guild, userId, usualChannelId);
}

/** Where the operator is, if the bot should come there by itself. */
function shouldAttend(guild: Guild): boolean {
  if (!bosonKey() || !guild.available) return false;
  const channel = channelOf(guild, getAppConfig().discord.operatorUserId);
  return channel?.type === ChannelType.GuildVoice
    && channel.id !== guild.afkChannelId
    && !answersIn({ id: channel.id, guildId: guild.id })
    && !isRestarting();
}

function attend(guild: Guild): void {
  // One that is joining looks again where they are when it has arrived.
  if (!shouldAttend(guild) || callIn(guild.id) || isJoining(guild.id)) return;
  join(guild, getAppConfig().discord.operatorUserId).catch((err: Error) => {
    console.warn(`[voice] Did not join by itself: ${err.message}`);
  });
}

/** The operator can be in a voice channel already when the bot starts. */
export function attendAll(client: Client): void {
  for (const guild of client.guilds.cache.values()) attend(guild);
}

export function followVoiceState(before: VoiceState, after: VoiceState): void {
  if (before.channelId === after.channelId) return; // muted, or the like
  const call = callIn(after.guild.id);
  if (call?.userId === after.id && after.channelId !== call.channelId) call.end();
  if (after.id === getAppConfig().discord.operatorUserId) attend(after.guild);
}

export async function handleVoice(interaction: ChatInputCommandInteraction): Promise<void> {
  const refuse = (content: string) => interaction.reply({ content, ephemeral: true });
  if (!interaction.inCachedGuild()) return void (await refuse("Voice calls work only on a server."));
  if (guestThreadFor(interaction.channelId)) return void (await refuse("Voice calls are not for guest threads."));

  const { guild, user, channel } = interaction;
  const call = callIn(guild.id);
  if (interaction.options.getSubcommand() === "leave") {
    if (!call) return void (await refuse("I am not in a voice call here."));
    call.end();
    await interaction.reply("👋 Left the voice channel.");
    return;
  }

  if (call) return void (await refuse(`I am already in a call in <#${call.channelId}>. End it with \`/voice leave\`.`));
  await interaction.deferReply();
  try {
    const joined = await join(guild, user.id, channel?.isThread() ? channel.parentId : channel?.id);
    await interaction.editReply({
      content: `🎙️ Listening to <@${user.id}> in <#${joined}>. \`/voice leave\` ends the call.`,
      allowedMentions: { parse: [] },
    });
  } catch (err) {
    console.error("[voice] Could not start a call:", err);
    await interaction.editReply(`Could not start the voice call: ${(err as Error).message}.`);
  }
}
