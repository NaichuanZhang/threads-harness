// ---------------------------------------------------------------------------
// Access control — who may drive the bot.
//
// Every session child runs with the whole bot environment and no tool policy,
// so "can talk to the bot" means "has a shell on this machine and every key on
// it". The Discord side is therefore an allowlist of user ids, checked before
// anything is parsed, logged to a session or replied to.
//
// Who is allowed comes from shared/config.ts; no ids live here. No db, no
// Discord, no network. `config` is injectable for tests.
// ---------------------------------------------------------------------------

import { PROVIDERS, setUpProviders } from "../providers/registry.js";
import { isPersonal, type AgentProvider } from "../providers/types.js";
import { getAppConfig, type AppConfig, type GuestThread } from "./config.js";

/**
 * Is this Discord user allowed to trigger the bot? The operator always is, so a
 * bad allowlist can never lock them out. Unknown/empty ids never are, and with
 * no operator configured nobody is let in by default.
 *
 * A subscription is personal, so while there is nothing else to run on, the
 * operator is the only one let in.
 */
export function isUserAllowed(
  userId: string | null | undefined,
  config: AppConfig = getAppConfig(),
  providers: readonly SignedIn[] = PROVIDERS,
): boolean {
  if (!userId) return false;
  const { operatorUserId, allowedUserIds } = config.discord;
  return userId === operatorUserId || (allowedUserIds.includes(userId) && servesOthers(providers));
}

type SignedIn = Pick<AgentProvider, "auth">;

const servesOthers = (providers: readonly SignedIn[]) => providers.some((provider) => !isPersonal(provider.auth()));

/** May this user's message go to this provider? The operator's own subscription is only for them. */
export function mayUse(userId: string, provider: SignedIn, config: AppConfig = getAppConfig()): boolean {
  return !isPersonal(provider.auth()) || (userId !== "" && userId === config.discord.operatorUserId);
}

export function personalPlanNote(provider: Pick<AgentProvider, "label">): string {
  return `${provider.label} runs on the operator's own subscription here, so only they can use it.`;
}

/** May this user make scheduled jobs run? Jobs run as the operator, on any provider that is set up. */
export function mayScheduleJobs(userId: string, config: AppConfig = getAppConfig()): boolean {
  return setUpProviders().every((provider) => mayUse(userId, provider, config));
}

/** What the sign-in means for who can use the bot, for the boot log. */
export function accessWarnings(config: AppConfig, providers: readonly SignedIn[] = PROVIDERS): string[] {
  if (servesOthers(providers)) return [];
  const { operatorUserId, allowedUserIds } = config.discord;
  const others = allowedUserIds.filter((id) => id !== operatorUserId).length;
  return [
    ...(operatorUserId ? [] : ["On a subscription only the operator can use the bot, and discord.operatorUserId is not set."]),
    ...(others ? [`On a subscription only the operator can use the bot: ${others} other allowed user(s) are ignored. Use an API key to serve them.`] : []),
  ];
}

// ---------------------------------------------------------------------------
// Guest threads
// ---------------------------------------------------------------------------

/**
 * The guest-thread entry for this exact channel id, if there is one. A thread
 * listed here never reaches a normal session, whoever writes in it: guests can
 * read everything said there, so the bot must not have anything to leak.
 */
export function guestThreadFor(
  channelId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): GuestThread | undefined {
  if (!channelId) return undefined;
  return config.discord.guestThreads.find((t) => t.threadId === channelId);
}

/** May this user talk to the limited assistant in that thread? */
export function isGuestAllowed(
  thread: GuestThread,
  userId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): boolean {
  if (!userId) return false;
  return thread.userIds.includes(userId) || isUserAllowed(userId, config);
}

// ---------------------------------------------------------------------------
// Mention-only servers
// ---------------------------------------------------------------------------

/**
 * Is this guild listed in `discord.mentionOnlyGuildIds`? In those servers the bot
 * never speaks unprompted: every message needs a direct @mention, even inside
 * a thread the bot created or a monitored channel. Who may mention it is still
 * decided by the user allowlist above.
 */
export function isMentionOnlyGuild(
  guildId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): boolean {
  if (!guildId) return false;
  return config.discord.mentionOnlyGuildIds.includes(guildId);
}

/**
 * Does the message text itself tag this user? Stricter than discord.js
 * `mentions.has()`, which also counts @everyone, role pings and replies.
 */
export function isDirectMention(content: string, userId: string): boolean {
  return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`);
}
