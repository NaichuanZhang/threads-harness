// The places of apps, and where one may wake the agent. An app is let in by its entry in data/config.json;
// what is refused here is refused although the entry covers it, or because Discord says so.

import { isMissingPermission } from "../agent/discord-errors.js";
import { getChannelConfig } from "../db/index.js";
import { answersIn, guestThreadFor } from "../shared/access.js";
import { coversPlace, namesPlace, type App, type Whereabouts } from "../shared/apps.js";
import type { SdkChannelTarget } from "../sdk/index.js";
import { Refusal } from "./request.js";

/** A thread or DM, as Discord knows it. */
export type Target = SdkChannelTarget & { isThread: () => boolean; isDMBased: () => boolean };

export type Found =
  | { target: Target }
  /** No thread or DM, or none that the bot can see (`isHidden`). */
  | { problem: "gone" | "other"; isHidden?: boolean }
  /** Discord did not answer. */
  | { problem: "unreachable" };

/** Discord said no. Anything else, a lost connection for example, says nothing about the place. */
export const isRefusal = (err: unknown): boolean => [400, 403, 404].includes((err as { status?: number } | null)?.status ?? 0);

/** What Discord's no means, for whoever wrote the app. */
export function reasonOf(err: unknown): string {
  if (isMissingPermission(err)) return "the bot does not have the permission for this there";
  return `Discord refused it: ${err instanceof Error ? err.message : String(err)}`;
}

/** Ask Discord, also when it is cached: it may be gone. */
export async function findPlace(client: any, id: string): Promise<Found> {
  try {
    const channel = await client.channels.fetch(id, { force: true });
    if (!channel) return { problem: "gone" };
    return channel.isThread() || channel.isDMBased() ? { target: channel } : { problem: "other" };
  } catch (err) {
    // Hidden from the bot is not deleted: somebody may be changing who sees it.
    return isRefusal(err) ? { problem: "gone", isHidden: (err as { status?: number }).status === 403 } : { problem: "unreachable" };
  }
}

/** The channel as Discord has it now. Ends the request when there is none, or the app may not have it. */
export async function fetchPlace(client: any, name: string, app: App, id: string): Promise<any> {
  let channel: any;
  try {
    channel = await client.channels.fetch(id, { force: true });
  } catch (err) {
    if (!isRefusal(err)) throw new Refusal(503, "Discord does not answer");
  }
  if (!channel) throw new Refusal(404, "there is no such place, or the bot cannot see it");
  const where = { id, parentId: channel.isThread() ? channel.parentId : null, guildId: channel.guildId };
  if (!coversPlace(app, where)) throw new Refusal(403, `"${name}" cannot use that place: it is not in its places`);
  return channel;
}

/** Why this app may not wake the agent there, in words for whoever wrote it. Undefined: it may. */
export function whyNotThere(name: string, app: App, where: Whereabouts): string | undefined {
  const { id, parentId } = where;
  // Whoever is let in as a guest reads everything said there.
  if (guestThreadFor(id) || guestThreadFor(parentId)) return "guests read along there";
  if (!coversPlace(app, where)) return "that place is not in its places";
  if (namesPlace(app, id)) return undefined;
  // What the app said itself is no reason: it may be why it sees to the place.
  const answers = answersIn(where, { but: name });
  if (answers) return `the bot ${answers.rule === "never" ? "answers nobody" : "only answers mentions"} there; list the thread itself to allow it`;
  if (getChannelConfig(parentId ?? id)?.enabled === false) return "the bot is switched off in that channel; list the thread itself to allow it";
  return undefined;
}
