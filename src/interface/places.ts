// Where an app may wake the agent. An app is let in by its entry in data/config.json;
// what is refused here is refused although the entry covers it, or because Discord says so.

import { getChannelConfig } from "../db/index.js";
import { guestThreadFor, isMentionOnlyGuild } from "../shared/access.js";
import { coversPlace, namesPlace, type App, type Whereabouts } from "../shared/apps.js";
import type { SdkChannelTarget } from "../sdk/index.js";

/** A thread or DM, as Discord knows it. */
export type Target = SdkChannelTarget & { isThread: () => boolean; isDMBased: () => boolean };

export type Found =
  | { target: Target }
  /** No thread or DM, or none that the bot can see. */
  | { problem: "gone" | "other" }
  /** Discord did not answer. */
  | { problem: "unreachable" };

/** Discord said no. Anything else, a lost connection for example, says nothing about the place. */
export const isRefusal = (err: unknown): boolean => [400, 403, 404].includes((err as { status?: number } | null)?.status ?? 0);

/** Ask Discord, also when it is cached: it may be gone. */
export async function findPlace(client: any, id: string): Promise<Found> {
  try {
    const channel = await client.channels.fetch(id, { force: true });
    if (!channel) return { problem: "gone" };
    return channel.isThread() || channel.isDMBased() ? { target: channel } : { problem: "other" };
  } catch (err) {
    return { problem: isRefusal(err) ? "gone" : "unreachable" };
  }
}

/** Why this app may not wake the agent there, in words for whoever wrote it. Undefined: it may. */
export function whyNotThere(app: App, where: Whereabouts): string | undefined {
  const { id, parentId, guildId } = where;
  // Whoever is let in as a guest reads everything said there.
  if (guestThreadFor(id) || guestThreadFor(parentId)) return "guests read along there";
  if (!coversPlace(app, where)) return "that place is not in its places";
  if (namesPlace(app, id)) return undefined;
  if (isMentionOnlyGuild(guildId)) return "the bot only answers mentions in that server; list the thread itself to allow it";
  if (getChannelConfig(parentId ?? id)?.enabled === false) return "the bot is switched off in that channel; list the thread itself to allow it";
  return undefined;
}
