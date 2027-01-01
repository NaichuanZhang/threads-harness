// ---------------------------------------------------------------------------
// /wakes: what apps say is open, and whether they may wake an agent for it
//
// A person who stops an agent also stops the apps from waking it again for the same
// things. Only this command ends that: an ordinary message does not, because people
// write in a thread to stop things too.
// ---------------------------------------------------------------------------

import {
  ButtonStyle,
  ComponentType,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { inState, openItems, titleOf, type ItemState, type OpenItem, type OpenList } from "../interface/open-list.js";
import type { ListKey, WakeService } from "../interface/wake-service.js";
import { inWords, shownItem } from "../interface/wake-text.js";
import { allLists, areAppsStopped } from "../interface/store.js";
import { createLogger } from "../logging/logger.js";

const log = createLogger("bot");

const PREFIX = "wakes:";
/** Discord takes 25 choices in a menu, and 2000 characters in a message. */
const MOST_CHOICES = 25;
const MOST_CHARS = 1900;
const SHOWN_ITEMS = 5;

export const wakesCommand = {
  name: "wakes",
  description: "What apps and plugins say is open, with Pause and Go on",
} as const;

let service: WakeService | undefined;

/** Undefined: this bot has none (yet), so there is nothing to hold. */
export function setWakeService(wakes: WakeService | undefined): void {
  service = wakes;
}

// ---------------------------------------------------------------------------
// Whoever stops an agent
// ---------------------------------------------------------------------------

/**
 * Somebody stops the agent here and in the threads below. Call this first: what an app
 * adds after it is not what they stopped. How many items that holds, or undefined when
 * they could not be held.
 */
export const holdItems = (channelId: string): number | undefined => unlessBroken(() => service?.hold(channelId) ?? 0);

/** The same, with a line for the reply, or nothing. */
export function holdWakes(channelId: string): string {
  const count = holdItems(channelId);
  if (count === undefined) return NOT_HELD;
  if (count === 0) return "";
  return `\n-# 🔕 ${count} open item${count === 1 ? "" : "s"} from apps on hold. Nothing wakes me for ${count === 1 ? "it" : "them"} until you choose Go on in \`/wakes\`.`;
}

/** The same for everything everywhere, for lists that come later too. */
export function stopWakes(): string {
  const isStopped = unlessBroken(() => service?.stopAll() ?? false);
  if (isStopped === undefined) return NOT_HELD;
  return isStopped ? "\n-# 🔕 Apps wake no agent any more, until you press Go on in `/wakes`." : "";
}

const NOT_HELD = "\n-# ⚠️ I could not keep that apps are not to wake me here, so they may do it again. See `/logs`.";

/** The agent has to stop, whatever is wrong with the database. */
function unlessBroken<T>(change: () => T): T | undefined {
  try {
    return change();
  } catch (err) {
    log.error("Could not hold what apps have open", err);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The overview
// ---------------------------------------------------------------------------

const STATES: Record<ItemState, string> = {
  waiting: "⏳ in the next wake",
  woken: "🔔 the agent knows",
  held: "✋ on hold",
  given_up: "🔕 given up",
};

const keyOf = ({ app, name }: ListKey): string => `${app}/${name}`;
const labelOf = (list: OpenList): string => (list.plugin ? titleOf(list) : keyOf(list));
/** Would Go on change anything? */
const isHeldUp = (list: OpenList): boolean => list.paused || inState(list, "held", "given_up").length > 0;
const canPause = (list: OpenList): boolean => !list.paused;

function itemLine({ id, text, state, since }: OpenItem, now: number): string {
  return `- ${shownItem(id, text, 80)} · ${STATES[state]}, ${inWords(now - since)} old`;
}

function listText(list: OpenList, now: number): string {
  const items = openItems(list);
  const more = items.length - SHOWN_ITEMS;
  const why = service?.whyNot(list);
  return [
    `**${labelOf(list)}** in <#${list.placeId}>${list.paused ? " · ⏸️ paused" : ""}${why ? ` · ⚠️ not now: ${why}` : ""}`,
    ...items.slice(0, SHOWN_ITEMS).map((item) => itemLine(item, now)),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

function menu(action: "pause" | "goon", placeholder: string, lists: readonly OpenList[]) {
  if (lists.length === 0) return [];
  const options = lists.slice(0, MOST_CHOICES).map((list) => ({
    label: labelOf(list), value: keyOf(list), description: `${openItems(list).length} open`,
  }));
  return [{
    type: ComponentType.ActionRow as const,
    components: [{ type: ComponentType.StringSelect as const, customId: `${PREFIX}${action}`, placeholder, options }],
  }];
}

const goOnButton = {
  type: ComponentType.ActionRow as const,
  components: [{ type: ComponentType.Button as const, customId: `${PREFIX}all`, label: "Go on", style: ButtonStyle.Success as const }],
};

/** Those of the place it is asked in come first, then those that wait for a person. */
export function wakesView(channelId: string, now = Date.now()) {
  const rank = (list: OpenList) => (list.placeId === channelId || list.parentId === channelId ? 0 : 2) + (isHeldUp(list) ? 0 : 1);
  const lists = allLists().filter((list) => (openItems(list).length > 0 || list.paused) && (service?.isWanted(list) ?? true)).sort((a, b) => rank(a) - rank(b));
  const isStopped = areAppsStopped();
  const parts = [
    ...(isStopped ? ["🛑 Somebody used `/stopall`, so no app wakes an agent. Go on ends that."] : []),
    ...(lists.length === 0 ? ["No app has anything open."] : lists.map((list) => listText(list, now))),
  ];
  let content = "";
  let shown = 0;
  for (const part of parts) {
    if (content.length + part.length > MOST_CHARS) break;
    content += `${content ? "\n\n" : ""}${part}`;
    shown += 1;
  }
  if (shown < parts.length) content += `\n\n-# and ${parts.length - shown} more`;
  return {
    content,
    allowedMentions: { parse: [] },
    components: [
      ...(isStopped ? [goOnButton] : []),
      ...menu("goon", "Go on with…", lists.filter(isHeldUp)),
      ...menu("pause", "Pause…", lists.filter(canPause)),
    ],
  };
}

export async function handleWakes(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.reply({ ...wakesView(interaction.channelId), ephemeral: true });
}

export const isWakesCustomId = (customId: string): boolean => customId.startsWith(PREFIX);

/** Pause or Go on. The overview shows what came of it. */
export async function handleWakesClick(interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
  const action = interaction.customId.slice(PREFIX.length);
  const [app, name] = (interaction.isStringSelectMenu() ? interaction.values[0] ?? "" : "").split("/");
  if (action === "all") service?.goOnAll();
  else if (action === "goon") service?.goOn({ app, name });
  else if (action === "pause") service?.pause({ app, name });
  log.info("Somebody changed what apps may wake an agent for", { action, app, list: name, userId: interaction.user.id });
  await interaction.update(wakesView(interaction.channelId));
}
