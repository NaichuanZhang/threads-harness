// ---------------------------------------------------------------------------
// Shared conversation history tools — bridged into every SDK session
//
// The log holds every user's messages from every server and DM. A session reads
// its own server, or its own DM, or only the places of its context. Searching all of it takes an explicit
// `scope: "all"`, and works only in the operator's DM with the bot.
//
// `get_channel_history` (agent/tools.ts) reads Discord instead of the log, and
// follows the same rule through resolveScope() and channelRefusal().
// ---------------------------------------------------------------------------

import { getRecentMessages, getConversationStats, type ConversationScope } from "../db/index.js";
import { getAppConfig } from "./config.js";
import { isInContext, type Context } from "./contexts.js";

/** Where a session lives. Comes from the Discord channel, never from the model. */
export interface ConversationPlace {
  channelId: string;
  /** Unset for a DM. */
  guildId?: string | null;
  /** The person on the other side of a DM. */
  dmUserId?: string | null;
  /** When it shares what it knows with some places only. */
  context?: Context;
}

/**
 * What this call may read. The operator is recognised by the DM the session
 * lives in, not by who spoke last: an answer in a server is read by everyone
 * there, and the operator's scheduled jobs run in their name wherever they post.
 */
export function resolveScope(requested: unknown, place: ConversationPlace): ConversationScope {
  if (place.context) {
    if (requested === "all") throw new Error("This conversation can only read the places it shares its context with. Leave the scope out.");
    // Its own place too: a fork is not named in the config.
    return { within: [...place.context.within, place.channelId], except: place.context.except };
  }
  if (requested === "all") {
    const { operatorUserId } = getAppConfig().discord;
    const isOperatorDm = !place.guildId && Boolean(operatorUserId) && place.dmUserId === operatorUserId;
    if (!isOperatorDm) {
      throw new Error("scope 'all' is only for the operator, in their own direct message with the bot. Leave it out to read here.");
    }
    return "all";
  }
  return place.guildId ? { guildId: place.guildId } : { channelId: place.channelId };
}

function describeScope(scope: ConversationScope): string {
  if (scope === "all") return "all";
  if ("within" in scope) return "the places that share this context";
  return "guildId" in scope ? "this server" : "this conversation";
}

/**
 * Why a channel may not be read in this scope, or null when it may. Takes the
 * channel Discord returned: the id a model asked for says nothing about whose it is.
 */
export function channelRefusal(scope: ConversationScope, channel: { id: string; guildId?: string | null; parentId?: string | null }): string | null {
  if (scope === "all") return null;
  if ("within" in scope) return isInContext(scope, { ...channel, channelId: channel.id }) ? null : `Channel ${channel.id} is not one of ${describeScope(scope)}, so it cannot be read from here.`;
  if ("guildId" in scope ? channel.guildId === scope.guildId : channel.id === scope.channelId) return null;
  return `Channel ${channel.id} is outside ${describeScope(scope)}, so it cannot be read from here. ` +
    "Only the operator can read it, with scope 'all' in their own direct message with the bot.";
}

// ---------------------------------------------------------------------------
// Tool handler
// ---------------------------------------------------------------------------

export function handleConversationHistoryTool(
  name: string,
  input: Record<string, unknown>,
  place: ConversationPlace,
): string {
  try {
    const scope = resolveScope(input.scope, place);
    switch (name) {
      case "get_conversation_history": {
        const hours = (input.hours as number) || 24;
        const limit = Math.min((input.limit as number) || 100, 500);
        const role = input.role as string | undefined;

        const messages = getRecentMessages({
          scope,
          sinceMs: hours * 60 * 60 * 1000,
          limit,
          role,
        });

        const formatted = messages.map((m) => ({
          role: m.role,
          content: m.content.slice(0, 500), // Truncate long messages
          channel: m.discordKey || m.channelId || "unknown",
          userId: m.userId,
          timestamp: new Date(m.createdAt).toISOString(),
          hasMore: m.content.length > 500,
          ...(m.sideSession ? { side_question: true } : {}),
        }));

        return JSON.stringify({
          scope: describeScope(scope),
          count: formatted.length,
          hours_back: hours,
          messages: formatted,
        });
      }

      case "get_conversation_stats": {
        const hours = (input.hours as number) || 24;
        const stats = getConversationStats(scope, hours * 60 * 60 * 1000);
        return JSON.stringify({ scope: describeScope(scope), ...stats });
      }

      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  } catch (err) {
    return JSON.stringify({
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
