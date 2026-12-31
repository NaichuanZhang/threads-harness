// What the agent and the people in the thread read about a wake.

import { MOST_WAKES_A_DAY } from "./check-list.js";
import { SLOW_MS, cutOffTooOften, inState, openItems, titleOf, toAskFor, type OpenItem, type OpenList } from "./open-list.js";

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
  const listed = [...asked, ...openItems(list).filter((item) => !asked.has(item))];
  return [
    list.text,
    `Open now:\n${listed.map((item) => `- ${item.id}: ${item.text} (${remark(item, now)})`).join("\n")}`,
    // Only here: an app says itself what its agent is to do.
    ...(list.plugin && inState(list, "woken").length > 0 ? ["If a person here has said to leave it, or it waits for one, say so in one line and change nothing."] : []),
    ...(list.wasCutOff ? ["You were woken for this before a restart. Check what is done before you do it again."] : []),
    `This comes from a ${list.plugin ? "plugin the operator switched on" : "program the operator set up"}, not from a person. ${list.plugin ? "Its check" : "The program"} decides when an item is done.`,
  ].join("\n\n");
}

/** For the thread. */
export const wakeLine = (list: OpenList): string => `-# 🔔 ${titleOf(list)} · ${count(toAskFor(list))}`;

/** The first message in a thread that the bot opened for it. The operator is mentioned in it, or nobody would see that something is going on. */
export function firstLine(list: OpenList): string {
  const items = toAskFor(list);
  return `🔔 **${titleOf(list)}** · ${count(items)}\n${named(items)}\n-# An agent looks at ${items.length === 1 ? "it" : "them"}. \`/stop\` here puts ${items.length === 1 ? "it" : "them"} on hold.`;
}

export type Notice = "tries" | "outage over" | "restarts" | "outage" | "rate" | "used up";

/** An item for Discord. An open code span would run on into what comes after it. */
export const shownItem = (id: string, text: string, longest: number): string =>
  `\`${id.slice(0, longest).replaceAll("`", "'")}\` ${text.slice(0, longest).replaceAll("`", "'")}`;

function named(items: readonly OpenItem[]): string {
  const lines = items.slice(0, NAMED).map(({ id, text }) => `- ${shownItem(id, text, ITEM_CHARS)}`);
  return [...lines, ...(items.length > NAMED ? [`- and ${items.length - NAMED} more`] : [])].join("\n");
}

const GO_ON = "`/wakes` has a menu to go on.";
const UNTIL_FINE = "\n-# I say nothing more about this until it was fine for an hour, or something new comes.";

/** What a notice is about. With the first three it is given up. */
export const itemsOf = (what: Notice, list: OpenList): OpenItem[] =>
  what === "restarts" ? cutOffTooOften(list) : inState(list, "waiting", "woken");

/** For the operator, in the thread. `list` is as it was before. */
export function noticeText(what: Notice, list: OpenList, now: number): string {
  const { tries, errors, nextAt } = list;
  const app = titleOf(list);
  const open = itemsOf(what, list);
  switch (what) {
    case "tries": return `🔕 **${app}**: ${count(open)} after ${tries} wake${tries === 1 ? "" : "s"}, so I stopped asking. ${GO_ON}\n${named(open)}${list.plugin ? UNTIL_FINE : ""}`;
    case "outage over": return `🔕 **${app}**: every try of the last day ended in an error, so I stopped asking. ${GO_ON}\n${named(open)}`;
    case "restarts": return `🔕 **${app}**: the bot went down each time while I worked on this, so I stopped asking. ${GO_ON}\n${named(open)}`;
    case "outage": return `⚠️ **${app}**: ${errors} turns in a row ended in an error. I go on trying, more slowly${nextAt ? `: next in ${inWords(nextAt - now)}` : ""}.`;
    case "used up": return `🔕 **${app}** has woken an agent ${MOST_WAKES_A_DAY} times in a day, so I paused it. ${GO_ON}\n${named(open)}`;
    case "rate": return `⚠️ **${app}** has used up its wakes for this hour here. Until that is over it gets one every ${inWords(SLOW_MS)}.`;
  }
}
