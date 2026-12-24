// ---------------------------------------------------------------------------
// Access control — who may drive the bot, and who may reach the dashboard API.
//
// Every session child runs with the whole bot environment and no tool policy,
// so "can talk to the bot" means "has a shell on this machine and every key on
// it". The Discord side is therefore an allowlist of user ids, checked before
// anything is parsed, logged to a session or replied to.
//
// Who is allowed comes from shared/config.ts; no ids live here. No db, no
// Discord, no network. `config` is injectable for tests.
// ---------------------------------------------------------------------------

import { timingSafeEqual } from "node:crypto";
import { getAppConfig, type AppConfig, type GuestThread } from "./config.js";

/**
 * Is this Discord user allowed to trigger the bot? The operator always is, so a
 * bad allowlist can never lock them out. Unknown/empty ids never are, and with
 * no operator configured nobody is let in by default.
 */
export function isUserAllowed(
  userId: string | null | undefined,
  config: AppConfig = getAppConfig(),
): boolean {
  if (!userId) return false;
  const { operatorUserId, allowedUserIds } = config.discord;
  return userId === operatorUserId || allowedUserIds.includes(userId);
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

// ---------------------------------------------------------------------------
// Gateway (dashboard API + log websocket)
// ---------------------------------------------------------------------------

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Headers a reverse proxy adds; their presence means the socket peer is not the real client. */
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"];

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_NAMES.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * True when a request comes straight from this machine, on purpose. Local
 * scripts and the dashboard in a local browser reach the API this way. A
 * request relayed by a local reverse proxy/tunnel looks loopback at the socket,
 * so any proxy header disqualifies it. So does a foreign `Origin` or `Host`:
 * any web page open on this machine can send requests to localhost, directly
 * or through a DNS name that resolves to it.
 */
export function isLocalRequest(
  remoteAddress: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (!remoteAddress || !LOOPBACK.has(remoteAddress)) return false;
  if (PROXY_HEADERS.some((h) => headers[h] !== undefined)) return false;
  const { host, origin } = headers;
  if (host !== undefined && !isLocalUrl(`http://${host}`)) return false;
  return origin === undefined || isLocalUrl(String(origin));
}

/** Constant-time token comparison. An empty expected token never matches. */
export function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Pull a token from `Authorization: Bearer`, `x-gateway-token`, or `?token=`. */
export function extractToken(
  headers: Record<string, string | string[] | undefined>,
  queryToken?: string | null,
): string | undefined {
  const auth = headers["authorization"];
  const authValue = Array.isArray(auth) ? auth[0] : auth;
  const bearer = authValue?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer.trim();
  const custom = headers["x-gateway-token"];
  const customValue = Array.isArray(custom) ? custom[0] : custom;
  if (customValue) return customValue.trim();
  return queryToken || undefined;
}

/**
 * May this request use the dashboard API / log stream?
 * Local callers are trusted; everyone else needs the gateway token.
 */
export function isGatewayRequestAllowed(opts: {
  remoteAddress: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  queryToken?: string | null;
  expectedToken: string;
}): boolean {
  if (isLocalRequest(opts.remoteAddress, opts.headers)) return true;
  return tokenMatches(extractToken(opts.headers, opts.queryToken), opts.expectedToken);
}
