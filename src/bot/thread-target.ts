// Where the bot can open a thread for somebody who names a channel: /fork, and a voice call.

import type { GuildMember, PermissionsString, TextChannel } from "discord.js";
import { getChannelConfig } from "../db/index.js";
import { guestThreadFor } from "../shared/access.js";

/** "CreatePublicThreads" as Discord shows it. */
const permissionName = (permission: string): string => permission.replace(/(?<=[a-z])(?=[A-Z])/g, " ");

/**
 * Why a person cannot have the bot open a thread in this channel, in words for them.
 * Undefined: they can. `needed` comes on top of what every thread needs.
 */
export function whyNoThreads(
  channel: TextChannel,
  { person, me }: { person: GuildMember; me: GuildMember | null },
  needed: { person?: PermissionsString[]; bot: PermissionsString[] },
): string | undefined {
  if (!channel.permissionsFor(person).has(["ViewChannel", ...(needed.person ?? [])])) return `You cannot write in threads of <#${channel.id}>.`;
  if (guestThreadFor(channel.id)) return `<#${channel.id}> is for guests.`;
  if (getChannelConfig(channel.id)?.enabled === false) return `I am switched off in <#${channel.id}>. \`/config toggle\` there switches me on.`;
  const missing = (["ViewChannel", "SendMessagesInThreads", ...needed.bot] as const).filter((one) => !me || !channel.permissionsFor(me).has(one));
  return missing.length > 0 ? `In <#${channel.id}> I need the permission ${missing.map(permissionName).join(", ")}.` : undefined;
}
