// What the bot needs in a server, and the link that adds it there with all of it.

import { OAuth2Scopes, PermissionFlagsBits } from "discord.js";

/** Keep in step with the list in docs/configuration.md. */
const BOT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.SendPolls,
  PermissionFlagsBits.SendVoiceMessages,
  PermissionFlagsBits.PinMessages,
  PermissionFlagsBits.CreateEvents,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
];

/** The link that adds the bot to a server with everything it needs. */
export function inviteUrl(appId: string): string {
  const params = new URLSearchParams({
    client_id: appId,
    scope: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands].join(" "),
    permissions: BOT_PERMISSIONS.reduce((sum, bit) => sum | bit, 0n).toString(),
  });
  return `https://discord.com/oauth2/authorize?${params}`;
}
