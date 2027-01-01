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
import type { AnswerRule } from "./app-places.js";
import type { Whereabouts } from "./apps.js";
import { getAppConfig, keptByApps, type AppConfig, type GuestServer, type GuestThread } from "./config.js";
import { findProfile } from "./profiles.js";

/**
 * Is this Discord user allowed to trigger the bot? The operator always is, so a
 * bad allowlist can never lock them out. Unknown/empty ids never are, and with
 * no operator configured nobody is let in by default.
 *
 * While the bot has nothing of its own to run on, no key, proxy or cloud account,
 * the operator is the only one let in.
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

/**
 * Who somebody is to this bot, from the id and never from the name: who runs it, who may
 * use it as well, or anybody else, other bots included.
 */
export type Role = "operator" | "allowed" | "outsider";

export function roleOf(userId: string | null | undefined, config: AppConfig = getAppConfig()): Role {
  if (userId && userId === config.discord.operatorUserId) return "operator";
  return isUserAllowed(userId, config) ? "allowed" : "outsider";
}

/**
 * May this person write to the agent of a place: as somebody who may use the bot, or
 * because its profile lets them? They get that profile and nothing else of the bot.
 */
export function mayWriteIn(userId: string | null | undefined, channelId: string, parentId?: string | null, config: AppConfig = getAppConfig()): boolean {
  return isUserAllowed(userId, config) || (userId != null && findProfile(config, channelId, parentId)?.people.includes(userId) === true);
}

/** Everybody isUserAllowed() lets in. */
export function allowedUsers(config: AppConfig = getAppConfig()): string[] {
  const { operatorUserId, allowedUserIds } = config.discord;
  return [...new Set([operatorUserId, ...allowedUserIds])].filter((id) => isUserAllowed(id, config));
}

type SignedIn = Pick<AgentProvider, "auth">;

const servesOthers = (providers: readonly SignedIn[]) => providers.some((provider) => !isPersonal(provider.auth()));

/** For the log: why isUserAllowed() refused someone who is on the list. Undefined for anyone else. */
export function whyRefused(userId: string, config: AppConfig = getAppConfig()): string | undefined {
  if (!config.discord.allowedUserIds.includes(userId)) return undefined;
  return "without an API key, a proxy or a cloud account only the operator is answered";
}

/** May this user's message go to this provider? One person's subscription is only for them. */
export function mayUse(userId: string, provider: SignedIn, config: AppConfig = getAppConfig()): boolean {
  return !isPersonal(provider.auth()) || (userId !== "" && userId === config.discord.operatorUserId);
}

/** For somebody who may not use it. */
export function refusalNote(provider: Pick<AgentProvider, "label" | "auth">): string {
  return provider.auth() === "plan"
    ? `${provider.label} runs on the operator's own subscription here, so only they can use it.`
    : `${provider.label} is not set up on this bot.`;
}

/** May this user make scheduled jobs run? Only the operator while an agent runs on their plan. */
export function mayScheduleJobs(userId: string, config: AppConfig = getAppConfig()): boolean {
  return setUpProviders().every((provider) => mayUse(userId, provider, config));
}

/** What the sign-in means for who can use the bot, for the boot log. */
export function accessWarnings(config: AppConfig, providers: readonly SignedIn[] = PROVIDERS): string[] {
  if (servesOthers(providers)) return [];
  const { operatorUserId, allowedUserIds } = config.discord;
  const others = allowedUserIds.filter((id) => id !== operatorUserId).length;
  const only = "Without an API key, a proxy or a cloud account, only the operator can use the bot";
  return [
    ...(operatorUserId ? [] : [`${only}, and discord.operatorUserId is not set.`]),
    ...(others ? [`${only}: ${others} other allowed user(s) are ignored.`] : []),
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
// Guest servers
// ---------------------------------------------------------------------------

/**
 * The entry that lets this person chat in this server, if there is one. It gives
 * them the limited assistant and nothing else. DMs have no server, so never there.
 */
export function guestServerFor(
  guildId: string | null | undefined,
  userId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): GuestServer | undefined {
  if (!guildId || !userId) return undefined;
  return config.discord.guestServers.find((s) => s.guildId === guildId && s.userIds.includes(userId));
}

// ---------------------------------------------------------------------------
// Who has to mention the bot
// ---------------------------------------------------------------------------

/**
 * Does the bot answer every message in a channel and its threads? Yes, unless
 * `/config answer-all enabled:false` set it to mentions. Takes the channel's settings,
 * for a thread those of its parent.
 */
export function answersEveryMessage(settings: Record<string, unknown> | undefined): boolean {
  return settings?.monitor !== false;
}

/**
 * Is this guild listed in `discord.mentionOnlyGuildIds`? In those servers the bot
 * never speaks unprompted: every message needs a direct @mention, even inside
 * a thread the bot created, whatever the channel is set to. Who may mention it is still
 * decided by the user allowlist above.
 */
export function isMentionOnlyGuild(
  guildId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): boolean {
  if (!guildId) return false;
  return config.discord.mentionOnlyGuildIds.includes(guildId);
}

export interface Answers {
  /** `mentions`: who mentions it directly gets an answer, in threads the bot opened too. `never`: nobody. */
  rule: AnswerRule;
  /** The app that said so. Unset when it is the config. */
  app?: string;
}

/**
 * How far the bot answers people there by itself. Undefined: as the channel is set. The strictest
 * counts of what the config says about the server, and apps about the thread, its channel and its
 * server. `but`: what that app said is left out.
 */
export function answersIn({ id, parentId, guildId }: Partial<Whereabouts>, { but }: { but?: string } = {}): Answers | undefined {
  const { all, unread } = keptByApps();
  const said = all.flatMap(({ app, answers }): Answers[] =>
    app === but ? [] : [id, parentId, guildId].flatMap((one) => {
      const rule = one ? answers[`discord:${one}`] : undefined;
      return rule ? [{ rule, app }] : [];
    }),
  );
  const never = said.find(({ rule }) => rule === "never");
  if (never) return never;
  // While nobody knows what apps said, the bot rather says too little where others read along.
  if (isMentionOnlyGuild(guildId) || (guildId && unread.length > 0)) return { rule: "mentions" };
  return said[0];
}

/**
 * Does the message text itself tag this user? Stricter than discord.js
 * `mentions.has()`, which also counts @everyone, role pings and replies.
 */
export function isDirectMention(content: string, userId: string): boolean {
  return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`);
}
