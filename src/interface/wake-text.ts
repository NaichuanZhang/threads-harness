// What the agent and the people in the thread read about a wake.

import { SLOW_MS, cutOffTooOften, inState, toAskFor, type OpenItem, type OpenList } from "./open-list.js";

/** Items named in a message to the operator. */
const NAMED = 5;
const ITEM_CHARS = 120;

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** "35 min", "4 h", "2 days" */
export function inWords(ms: number): string {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MINUTE))} min`;
  return ms < 2 * DAY ? `${Math.round(ms / HOUR)} h` : `${Math.round(ms / DAY)} days`;
}

const count = (items: readonly OpenItem[]): string => `${items.length} open item${items.length === 1 ? "" : "s"}`;

function remark({ state, since, wokenAt }: OpenItem, now: number): string {
  if (wokenAt === null && state !== "held") return "new";
  const age = `open for ${inWords(now - since)}`;
  return state === "held" ? `${age}, held by a person: leave it alone` : `${age}, you were told before`;
}

/** For the agent. `list` is as it was before this wake. */
export function wakeText(list: OpenList, now: number): string {
  const asked = new Set(toAskFor(list));
  const listed = [...asked, ...list.items.filter((item) => !asked.has(item))];
  return [
    list.text,
    `Open now:\n${listed.map((item) => `- ${item.id}: ${item.text} (${remark(item, now)})`).join("\n")}`,
    ...(list.wasCutOff ? ["You were woken for this before a restart. Check what is done before you do it again."] : []),
    "This comes from a program the operator set up, not from a person. The program decides when an item is done.",
  ].join("\n\n");
}

/** For the thread. */
export const wakeLine = (list: OpenList): string => `-# 🔔 ${list.app} · ${count(toAskFor(list))}`;

export type Notice = "tries" | "outage over" | "restarts" | "outage" | "rate";

/** An item for Discord. An open code span would run on into what comes after it. */
export const shownItem = (id: string, text: string, longest: number): string =>
  `\`${id.slice(0, longest).replaceAll("`", "'")}\` ${text.slice(0, longest).replaceAll("`", "'")}`;

function named(items: readonly OpenItem[]): string {
  const lines = items.slice(0, NAMED).map(({ id, text }) => `- ${shownItem(id, text, ITEM_CHARS)}`);
  return [...lines, ...(items.length > NAMED ? [`- and ${items.length - NAMED} more`] : [])].join("\n");
}

const GO_ON = "`/wakes` has a menu to go on.";

/** What a notice is about. With all but the last two it is given up. */
export const itemsOf = (what: Notice, list: OpenList): OpenItem[] =>
  what === "restarts" ? cutOffTooOften(list) : inState(list, "waiting", "woken");

/** For the operator, in the thread. `list` is as it was before. */
export function noticeText(what: Notice, list: OpenList, now: number): string {
  const { app, tries, errors, nextAt } = list;
  const open = itemsOf(what, list);
  switch (what) {
    case "tries": return `🔕 **${app}**: ${count(open)} after ${tries} wake${tries === 1 ? "" : "s"}, so I stopped asking. ${GO_ON}\n${named(open)}`;
    case "outage over": return `🔕 **${app}**: every try of the last day ended in an error, so I stopped asking. ${GO_ON}\n${named(open)}`;
    case "restarts": return `🔕 **${app}**: the bot went down each time while I worked on this, so I stopped asking. ${GO_ON}\n${named(open)}`;
    case "outage": return `⚠️ **${app}**: ${errors} turns in a row ended in an error. I go on trying, more slowly${nextAt ? `: next in ${inWords(nextAt - now)}` : ""}.`;
    case "rate": return `⚠️ **${app}** has used up its wakes for this hour here. Until that is over it gets one every ${inWords(SLOW_MS)}.`;
  }
}
