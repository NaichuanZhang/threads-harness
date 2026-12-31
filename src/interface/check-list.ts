// ---------------------------------------------------------------------------
// The open list of a plugin's check
//
// The rules are those of open-list.ts. Different from an app: the bot opens the threads,
// all that a plugin has open is one list, and something that is missing once is not
// done yet. A disk that is at 90 percent, at 89 and at 90 again is one thing, not two.
//
// Pure. The clock and the programs are in ../plugins/check-service.ts.
// ---------------------------------------------------------------------------

import { held, inState, openItems, received, released, type OpenItem, type OpenList, type PluginPart } from "./open-list.js";

const HOUR = 60 * 60_000;
/** What is missing for so long is done. */
export const GONE_MS = HOUR;
/** So long after the last wake something new goes into the same thread, where the agent knows what it found. */
const SAME_THREAD_MS = 12 * HOUR;
/** A result this old is looked at again before anybody is woken, asked again or told. */
export const FRESH_MS = 60_000;
/** Each wake can be an agent that works for a quarter of an hour. */
export const MOST_WAKES_A_DAY = 10;
const DAY = 24 * HOUR;

const NAME = "check";
/** No app in data/config.json can have a name like this. */
const PREFIX = "plugin:";
export const listKeyOf = (pluginKey: string): { app: string; name: string } => ({ app: `${PREFIX}${pluginKey}`, name: NAME });
export const pluginKeyOf = (app: string): string | undefined => (app.startsWith(PREFIX) ? app.slice(PREFIX.length) : undefined);

/** What a check has found. */
export interface CheckResult {
  text: string;
  items: ReadonlyArray<{ id: string; text: string }>;
  againAfterMs: number;
  maxTries: number;
}

export const hasThread = ({ placeId, plugin }: OpenList): boolean => plugin !== undefined && placeId !== plugin.channelId;

/** The list after a check. `channelId`: where the next thread is opened. */
export function checkedList(before: OpenList | undefined, { key, title, channelId }: { key: string } & Pick<PluginPart, "title" | "channelId">, result: CheckResult, now: number): OpenList {
  const isListed = ({ id }: OpenItem) => result.items.some((item) => item.id === id);
  // Also when it is listed again: the check may look once a day only, or the bot was off.
  const items = (before?.items ?? []).filter(({ goneAt }) => goneAt === undefined || now - goneAt < GONE_MS);
  const missing = items.filter((item) => !isListed(item)).map((item) => ({ ...item, goneAt: item.goneAt ?? now }));
  const staysThere = before && hasThread(before) && before.plugin!.channelId === channelId && (items.length > 0 || now - (before.lastWakeAt ?? 0) < SAME_THREAD_MS);
  // As if nothing was missing: whatever is gone goes on in its state when it comes back. Another channel, or the next thread, changes nothing about that.
  const known = before && { ...before, placeId: staysThere ? before.placeId : channelId, items: items.map(({ goneAt: _, ...item }) => item) };
  const sent = {
    placeId: staysThere ? before.placeId : channelId,
    text: result.text || (before?.text ?? ""),
    items: [...result.items, ...missing.map(({ id, text }) => ({ id, text }))],
    againAfterMs: result.againAfterMs,
    maxTries: result.maxTries,
  };
  const list = received(known, listKeyOf(key), sent, now);
  const goneAt = new Map(missing.map((item) => [item.id, item.goneAt]));
  return {
    ...list,
    items: list.items.map((item) => (goneAt.has(item.id) ? { ...item, goneAt: goneAt.get(item.id) } : item)),
    // A channel is in no other channel. Where a thread is, Discord has said.
    parentId: staysThere ? before.parentId : null,
    guildId: before?.guildId,
    plugin: { title, channelId, wakes: before?.plugin?.wakes ?? [], ...(staysThere && before.plugin!.isNewThread ? { isNewThread: true } : {}) },
  };
}

/** Its thread is there. Only that: a person can have stopped it while Discord made the thread. */
export const inThread = (list: OpenList, { id, parentId, guildId }: { id: string; parentId?: string | null; guildId?: string | null }): OpenList =>
  ({ ...list, placeId: id, parentId: parentId ?? null, guildId: guildId ?? null, plugin: { ...list.plugin!, isNewThread: true } });

/**
 * Its thread is gone, or no place for an agent any more. Whoever saw to that has had enough of what was said in
 * there. What nobody was told of yet is asked for in the next thread.
 */
export function withoutThread(list: OpenList): OpenList {
  const told = held({ ...list, items: list.items.filter(({ state }) => state !== "waiting") }).items;
  const items = list.items.map((item) => told.find(({ id }) => id === item.id) ?? item);
  return { ...list, items, nextAt: null, placeId: list.plugin!.channelId, parentId: null, plugin: withoutNew(list.plugin!) };
}

/** Somebody chose to be woken from now on: for all that is open, also what an agent was told before, or only for what comes. */
export function begun(list: OpenList, which: "all" | "new"): OpenList {
  const from = withFreshDay({ ...list, paused: false });
  if (which === "new") return held(from);
  return released({ ...from, items: from.items.map((item) => (item.goneAt === undefined && item.state === "woken" ? { ...item, state: "held" } : item)), nextAt: null });
}

const withoutNew = ({ isNewThread: _, ...plugin }: PluginPart): PluginPart => plugin;
const lately = ({ plugin }: OpenList, now: number): number[] => (plugin?.wakes ?? []).filter((at) => at > now - DAY && at <= now);

export const noteWake = (list: OpenList, now: number): OpenList => (list.plugin ? { ...list, plugin: { ...withoutNew(list.plugin), wakes: [...lately(list, now), now] } } : list);
/** The model did not answer, so nobody did anything. */
export const withoutLastWake = (list: OpenList): OpenList => (list.plugin ? { ...list, plugin: { ...list.plugin, wakes: list.plugin.wakes.slice(0, -1) } } : list);
export const isUsedUp = (list: OpenList, now: number): boolean => lately(list, now).length >= MOST_WAKES_A_DAY;
/** Somebody pressed Go on. */
export const withFreshDay = (list: OpenList): OpenList => (list.plugin ? { ...list, plugin: { ...list.plugin, wakes: [] } } : list);

/** The name of a thread, from what it is opened for. */
export function threadNameOf(list: OpenList): string {
  const [first, ...others] = inState(list, "waiting");
  return `${list.plugin!.title}: ${first?.id ?? "open"}${others.length > 0 ? ` and ${others.length} more` : ""}`.slice(0, 100);
}

export const isFresh = (list: OpenList, now: number): boolean => now >= list.sentAt && now - list.sentAt <= FRESH_MS;
export const isEmpty = (list: OpenList): boolean => openItems(list).length === 0;
