// ---------------------------------------------------------------------------
// The rules of a wake: what an app says is open, and when the agent hears of it
//
// An app sends the whole list of what still needs somebody. What is new on it wakes
// the agent, what is gone from it is done. Nobody else can close an item: not the
// agent, and not a turn that ended.
//
// Pure. The clock, the sessions and Discord are in wake-service.ts, the rows in store.ts.
// ---------------------------------------------------------------------------

import type { HowItEnded } from "../shared/thread-events.js";

/**
 * waiting   the next wake is about it: it is new, or somebody pressed Go on
 * woken     it has, and the app still lists it
 * held      somebody stopped the agent. Only a person brings it back
 * given_up  asked for often enough, and the operator was told
 */
export type ItemState = "waiting" | "woken" | "held" | "given_up";

export interface OpenItem {
  id: string;
  text: string;
  state: ItemState;
  /** Since when it is on the list (ms). */
  since: number;
  wokenAt: number | null;
  /** How many restarts cut off a turn that was about it. */
  restarts: number;
  /** Only of a plugin: since when its check does not list it any more. Nobody is asked about it, and it is kept for a while in case it comes back. */
  goneAt?: number;
}

/** What only the list of a plugin's check has, see check-list.ts. */
export interface PluginPart {
  /** What people read. `app` is a key. */
  title: string;
  /** Where its threads are opened. The list has this as its place until it has a thread. */
  channelId: string;
  /** Its wakes of the last day, for the most it may have. */
  wakes: number[];
  /** Its thread was opened for the next wake, and nothing stands in it yet. */
  isNewThread?: boolean;
}

export interface OpenList {
  app: string;
  name: string;
  /** The Discord id of the thread or DM, and what it is in. Undefined until Discord has said. */
  placeId: string;
  parentId?: string | null;
  guildId?: string | null;
  text: string;
  againAfterMs: number;
  /** More that is new within this time after a wake shares the next one. Missing in rows from before it could be set. */
  gatherMs?: number;
  maxTries: number;
  items: OpenItem[];
  /** Wakes since the last new item. */
  tries: number;
  /** Turns in a row that ended in an error. */
  errors: number;
  /** Somebody paused this list. */
  paused: boolean;
  /** Nothing goes out before the app sends the list again: it is old. */
  asleep: boolean;
  /** The next wake says that a restart came in between. */
  wasCutOff: boolean;
  lastWakeAt: number | null;
  /** When to ask again. Null while the turn that was woken is still running, and when nothing is out. */
  nextAt: number | null;
  /** The notices the operator has had, so that each comes once. */
  toldOutage: boolean;
  toldRate: boolean;
  sentAt: number;
  /** Set when a plugin's check says what is open, and not an app. */
  plugin?: PluginPart;
}

/** What an app sends. */
export interface SentList {
  placeId: string;
  text: string;
  againAfterMs: number;
  gatherMs?: number;
  maxTries: number;
  items: ReadonlyArray<{ id: string; text: string }>;
}

const MINUTE = 60_000;
/** How long to gather what is new, unless the app says. */
export const GATHER_MS = MINUTE;
/** After a failed turn: a minute, two, four … */
const LONGEST_PAUSE_MS = 30 * MINUTE;
/** So many failed turns in a row are a day, with these pauses. Not counted by the clock: the bot can be off, or everything stopped. */
const MOST_ERRORS = 52;
/** So many failed turns in a row are no hiccup any more. */
const TELL_AFTER_ERRORS = 3;
/** Something that was cut off more often than this may be what brings the bot down. */
const MOST_RESTARTS = 2;
/** A list its app has not sent for so long waits for it, after a restart or while the app was not allowed. */
const OLD_MS = 24 * 60 * MINUTE;
/** Above the hourly rate there is still one wake in this time. */
export const SLOW_MS = 10 * MINUTE;

/** What is open as far as anybody knows. */
export const openItems = (list: OpenList): OpenItem[] => list.items.filter((item) => item.goneAt === undefined);
export const inState = (list: OpenList, ...states: ItemState[]): OpenItem[] => openItems(list).filter((item) => states.includes(item.state));
/** What people read about whose list it is. */
export const titleOf = ({ app, plugin }: OpenList): string => plugin?.title ?? app;
const change = (list: OpenList, from: ItemState[], to: Partial<OpenItem>): OpenItem[] =>
  list.items.map((item) => (from.includes(item.state) && item.goneAt === undefined ? { ...item, ...to } : item));

const WORKS_AGAIN = { errors: 0, toldOutage: false };

/** The list after the app has sent it (again). The same one changes nothing but `sentAt`. */
export function received(before: OpenList | undefined, key: { app: string; name: string }, sent: SentList, now: number): OpenList {
  const known = before && before.placeId === sent.placeId ? before : undefined;
  const items = sent.items.map(({ id, text }) => {
    const old = known?.items.find((item) => item.id === id);
    return old ? { ...old, text } : { id, text, state: "waiting" as const, since: now, wokenAt: null, restarts: 0 };
  });
  const base: OpenList = known ?? {
    ...key, placeId: sent.placeId, text: "", againAfterMs: 0, maxTries: 0, items: [], tries: 0, errors: 0,
    paused: before?.paused ?? false, asleep: false, wasCutOff: false, lastWakeAt: null, nextAt: null, toldOutage: false, toldRate: false, sentAt: now,
  };
  const list = { ...base, text: sent.text, againAfterMs: sent.againAfterMs, gatherMs: sent.gatherMs, maxTries: sent.maxTries, items, asleep: false, sentAt: now };
  if (isOut(list)) return list;
  if (items.length === 0) return { ...list, ...WORKS_AGAIN, tries: 0, nextAt: null, wasCutOff: false };
  // While every turn fails, another item instead of the old one waits for the next try too.
  return { ...list, nextAt: list.errors > 0 ? list.nextAt : null, wasCutOff: false };
}

/** Is there something the agent was told about and has not dealt with? Also when it is missing at the moment: the wait goes on in case it comes back. */
const isOut = (list: OpenList): boolean => list.items.some(({ state }) => state === "woken");

/** What the harness knows at this moment. */
export interface Now {
  now: number;
  /** An agent is at work there. */
  isWorking: boolean;
  /** Somebody stopped all apps. */
  isStopped: boolean;
  /** Set when the app has used up its wakes for this hour there: when the next one may go out. */
  slowUntil?: number;
}

/** Has every try of a whole day failed? */
export const isOutageOver = ({ errors, nextAt }: OpenList): boolean => errors >= MOST_ERRORS && nextAt !== null;

/** "wake": now. "give_up": tell the operator, once. A number: look again at that time. Undefined: nothing to wait for. */
export type Decision = "wake" | "give_up" | number | undefined;

export function decide(list: OpenList, { now, isWorking, isStopped, slowUntil = 0 }: Now): Decision {
  if (isStopped || list.paused || list.asleep) return undefined;
  const isNew = inState(list, "waiting").length > 0;
  if (!isNew && inState(list, "woken").length === 0) return undefined;
  if (isOutageOver(list) && !isWorking) return "give_up";

  const isFailing = list.errors > 0 && list.nextAt !== null;
  // A last wake in the future: the clock was wrong then.
  const hadWake = list.lastWakeAt !== null && list.lastWakeAt <= now;
  const due = isNew
    ? Math.max(hadWake ? list.lastWakeAt! + (list.gatherMs ?? GATHER_MS) : 0, isFailing ? list.nextAt! : 0)
    // Without a word about how the turn ended, the wait counts from the wake.
    : list.nextAt ?? (list.lastWakeAt ?? 0) + list.againAfterMs;
  // What is new joins the running turn. The rest never interrupts anybody.
  if (!isNew && isWorking) return undefined;
  if (now < due) return due;
  if (!isNew && list.tries >= list.maxTries) return "give_up";
  return now < slowUntil ? slowUntil : "wake";
}

/** The items a wake is about. What somebody holds is named too, but is not asked for. */
export function toAskFor(list: OpenList): OpenItem[] {
  const isNew = inState(list, "waiting").length > 0;
  return inState(list, "waiting", "woken", ...(isNew ? (["given_up"] as const) : []));
}

/** The list once the wake is out. `isSlow`: the app is near its rate there, or above it. */
export function woken(list: OpenList, now: number, isSlow = false): OpenList {
  const isNew = inState(list, "waiting").length > 0;
  const asked = new Set(toAskFor(list).map(({ id }) => id));
  return {
    ...list,
    items: list.items.map((item) => (asked.has(item.id) ? { ...item, state: "woken", wokenAt: now } : item)),
    tries: isNew ? 1 : list.tries + 1,
    lastWakeAt: now,
    nextAt: null,
    wasCutOff: false,
    toldRate: list.toldRate && isSlow,
  };
}

/**
 * The list after a turn in its place has ended, whoever began that turn. One that a
 * person stopped is an ordinary end here: whoever stops the agent holds the list first,
 * and what has come since is not what they stopped.
 */
export function turnEnded(list: OpenList, how: HowItEnded, now: number): OpenList {
  const wasWoken = list.nextAt === null;
  if (how !== "error") {
    return { ...list, ...WORKS_AGAIN, nextAt: isOut(list) ? now + list.againAfterMs : null };
  }
  if (!isOut(list)) return list;
  // Somebody else's turn failed. That says nothing about ours, and the pause between failed tries stays as short as it is.
  if (!wasWoken) return list.errors > 0 ? list : { ...list, nextAt: Math.max(list.nextAt!, now + list.againAfterMs) };
  const errors = list.errors + 1;
  return {
    ...list,
    tries: Math.max(0, list.tries - 1),
    errors,
    nextAt: now + Math.min(MINUTE * 2 ** (errors - 1), LONGEST_PAUSE_MS),
  };
}

/** Has it failed for long enough to tell the operator? */
export const isOutage = (list: OpenList): boolean => list.errors >= TELL_AFTER_ERRORS && !list.toldOutage;

/** Somebody stopped the agent: nothing that is on the list now is asked for again. */
export function held(list: OpenList): OpenList {
  const next = { ...list, ...WORKS_AGAIN, items: change(list, ["waiting", "woken", "given_up"], { state: "held" }), wasCutOff: false };
  return isOut(next) ? next : { ...next, nextAt: null };
}

/** "Go on": everything on it counts as new. */
export function released(list: OpenList): OpenList {
  return { ...list, ...WORKS_AGAIN, paused: false, items: change(list, ["held", "given_up"], { state: "waiting", restarts: 0 }), tries: 0 };
}

/** The operator was told of these. What came since then is still asked for, and brings them along. */
export function givenUp(list: OpenList, which: readonly OpenItem[]): OpenList {
  const ids = new Set(which.map(({ id }) => id));
  const items = list.items.map((item) =>
    (ids.has(item.id) && (item.state === "waiting" || item.state === "woken") ? { ...item, state: "given_up" as const } : item));
  const next = { ...list, ...WORKS_AGAIN, items };
  return isOut(next) ? next : { ...next, nextAt: null, wasCutOff: false };
}

export const isOld = (list: OpenList, now: number): boolean => now - list.sentAt > OLD_MS;

/**
 * The list when the bot starts. A turn that was running about it is over, and nobody
 * knows how far it got. So it is asked for at once, with a word about that.
 */
export function afterRestart(list: OpenList, now: number): OpenList {
  const asleep = list.asleep || isOld(list, now);
  if (!isOut(list) || list.nextAt !== null) return { ...list, asleep };
  const items = list.items.map((item) => (item.state === "woken" ? { ...item, restarts: item.restarts + 1 } : item));
  return { ...list, asleep, items, tries: Math.max(0, list.tries - 1), nextAt: now, wasCutOff: true };
}

/** What was cut off so often that it is given up. */
export const cutOffTooOften = (list: OpenList): OpenItem[] => inState(list, "woken").filter(({ restarts }) => restarts > MOST_RESTARTS);
