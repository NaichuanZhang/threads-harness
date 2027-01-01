// The part of a plugin's card about what runs by itself: its check, with what it found and where it
// wakes agents, and its programs that stay on.

import { ButtonStyle, ChannelType, ComponentType, type ButtonInteraction } from "discord.js";
import { hasThread } from "../interface/check-list.js";
import { inState, openItems, type OpenList } from "../interface/open-list.js";
import { areAppsStopped } from "../interface/store.js";
import { shownItem } from "../interface/wake-text.js";
import { createLogger } from "../logging/logger.js";
import type { Begin, CheckService } from "../plugins/check-service.js";
import type { Found } from "../plugins/service.js";
import type { ServiceKeeper } from "../plugins/services.js";
import { change, type PluginId } from "../plugins/store.js";
import { plain } from "./plugin-text.js";

const log = createLogger("plugins");

const NAMED = 5;
/** Of an id and of a text, so that five of them, and the question, fit into what the card has room for. */
const SHOWN_CHARS = 55;

let service: CheckService | undefined;

/** Undefined: this bot runs no checks (yet). */
export function setCheckService(checks: CheckService | undefined): void {
  service = checks;
}

let keeper: ServiceKeeper | undefined;
export const setServiceKeeper = (one: ServiceKeeper | undefined): void => void (keeper = one);

/** When the programs that stay on are as they should be. */
export const servicesSettled = (): Promise<void> => keeper?.look() ?? Promise.resolve();

/** After every change of a plugin. */
export const noteChanged = (id: PluginId): void => (service?.changed(id), void keeper?.look());
export const noteUpdated = (id: PluginId): void => (service?.updated(id), void keeper?.look());
export const noteRemoved = (id: PluginId): void => (service?.removed(id), void keeper?.look());

/** The programs of a plugin that stay on, for its card. */
export function serviceLines({ id, entry, plugin }: Found): string[] {
  const names = Object.keys(plugin?.services ?? {});
  if (!entry.on || names.length === 0) return [];
  const states = keeper?.statesOf(id) ?? [];
  return names.map((name) => {
    const state = states.find((one) => one.name === name);
    if (state?.since !== undefined) return `🟢 \`${name}\` runs since ${ago(state.since)}`;
    return state?.problem ? `⚠️ \`${name}\` does not stay on: ${plain(state.problem.slice(-200))}` : `⚪ \`${name}\` is not running yet`;
  });
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

const ago = (time: number): string => `<t:${Math.floor(time / 1000)}:R>`;
const count = (items: readonly unknown[]): string => (items.length === 0 ? "nothing open" : `${items.length} open`);

function openText(list: OpenList | undefined): string {
  if (!list) return "";
  const held = inState(list, "held").length, givenUp = inState(list, "given_up").length;
  const parts = [...(held > 0 ? [`${held} on hold`] : []), ...(givenUp > 0 ? [`${givenUp} given up`] : [])];
  return `: ${count(openItems(list))}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}

export function checkLines({ id, entry, plugin }: Found): string[] {
  if (!plugin?.check) return [];
  const { every } = plugin.check;
  if (!entry.wakesIn) return [`**Check:** every ${every}, once it wakes somebody. **Wake an agent here** shows first what it finds.`];
  const past = service?.status(id);
  const last = past?.failures ? `⚠️ failing since ${ago(past.failingSince!)}, so nobody is woken: ${plain((past.problem ?? "").slice(0, 200))}` : past?.lastRunAt ? `last ${ago(past.lastRunAt)}${openText(past.list)}` : "not yet";
  const but = !entry.on ? "" : areAppsStopped() ? " · 🛑 not while everything is stopped, see `/wakes`" : past?.list?.paused ? " · ⏸️ paused, see `/wakes`" : past?.whyNot ? ` · ⚠️ not now: ${past.whyNot}` : "";
  return [`**Check:** every ${every}, ${last}`, `**Wakes an agent in:** <#${entry.wakesIn}>${but}`];
}

export type MakeButton<T> = (what: string, label: string, style?: ButtonStyle.Primary | ButtonStyle.Secondary) => T;

export const checkButtons = <T>({ entry, plugin }: Found, button: MakeButton<T>): T[] =>
  plugin?.check && entry.on ? [entry.wakesIn ? button("wake-nobody", "Wake nobody") : button("wake-here", "Wake an agent here")] : [];

/** What to do about what is open already. */
const choice = <T>(button: MakeButton<T>) => ({ type: ComponentType.ActionRow as const, components: [button("wake-new", "Only for new ones"), button("wake-all", "Wake for these", ButtonStyle.Primary)] });

// ---------------------------------------------------------------------------
// The buttons
// ---------------------------------------------------------------------------

export const isWakeButton = (what: string): boolean => what.startsWith("wake-");

/** What the card says next, and buttons for what is still to be decided. */
export interface Answer<T> {
  note: string;
  more?: ReturnType<typeof choice<T>>;
}

/** Can take as long as the check. Throws with a reason for the operator. */
export async function wakeClick<T>(one: Found, what: string, click: ButtonInteraction, button: MakeButton<T>): Promise<Answer<T>> {
  if (what === "wake-nobody") {
    change(one.id, { wakesIn: undefined });
    noteChanged(one.id);
    return { note: "It wakes nobody any more. An agent that is at work goes on." };
  }
  if (!service) throw new Error("This bot runs no checks");
  if (one.problem) throw new Error(one.problem);
  const channelId = channelOf(click);
  const why = service.whyNotIn(channelId);
  if (why) throw new Error(`Not in this channel: ${why}`);
  if (what === "wake-here") {
    const { items } = await service.tryOut(one);
    if (items.length > 0) {
      const known = service.status(one.id).list;
      const more = items.length - NAMED;
      const told = (id: string) => (known && hasThread(known) && known.items.some((item) => item.id === id && item.state === "woken") ? ` · an agent knows, in <#${known.placeId}>` : "");
      const lines = [...items.slice(0, NAMED).map(({ id, text }) => `- ${shownItem(id, text, SHOWN_CHARS)}${told(id)}`), ...(more > 0 ? [`- and ${more} more`] : [])];
      return { note: `The check works, and finds ${items.length} open:\n${lines.join("\n")}\nIs an agent to look at ${items.length === 1 ? "it" : "them"} now?`, more: choice(button) };
    }
  }
  const which: Begin = what === "wake-new" ? "new" : "all";
  const list = await service.begin(one.id, channelId, which);
  log.info("A plugin wakes agents from now on", { id: one.id, channelId, which });
  return { note: whatFollows(list, which, service.status(one.id).whyNot) };
}

function whatFollows(list: OpenList, which: Begin, whyNot: string | undefined): string {
  const where = hasThread(list) ? `in <#${list.placeId}>` : "in a new thread here";
  const later = openItems(list).length === 0 ? `Nothing is open now. When something is, it wakes an agent ${where}.` : `What is open now is on hold, see \`/wakes\`. For anything new it wakes an agent ${where}.`;
  if (areAppsStopped()) return "Saved. But everything is stopped with `/stopall`, so nobody is woken until somebody presses Go on in `/wakes`.";
  if (whyNot) return `Saved. But nobody is woken now: ${whyNot}.`;
  return which === "all" && inState(list, "waiting").length > 0 ? `An agent starts now, ${where}.` : later;
}

/** The text channel it was pressed in, or that of the thread. */
function channelOf({ channel, channelId }: ButtonInteraction): string {
  const where = channel?.isThread() ? channel.parent : channel;
  if (where?.type !== ChannelType.GuildText) throw new Error("It opens a thread for its work, and that needs a text channel of a server");
  return where.id ?? channelId;
}
