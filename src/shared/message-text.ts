// Everything a Discord message says, as plain text for an agent. Messages of apps are often only
// an embed or a card, and a forward or a poll has no text of its own.

import { formatForwardedBlock, forwardChannelLabel, renderEmbed, snapshotsFromMessage } from "../bot/forwarded.js";

type MessageLike = {
  content?: string | null;
  embeds?: readonly Parameters<typeof renderEmbed>[0][];
  components?: readonly unknown[];
  poll?: { question: { text?: string | null }; answers: { values(): Iterable<{ text?: string | null; voteCount?: number }> } } | null;
};

export function messageText(message: MessageLike): string {
  return [
    message.content?.trim(),
    ...(message.embeds ?? []).map(renderEmbed),
    cardText(message.components ?? []),
    pollText(message.poll),
    formatForwardedBlock(snapshotsFromMessage(message), { channelLabel: forwardChannelLabel(message) }),
  ].filter(Boolean).join("\n\n");
}

/** The text in a card made of components, from top to bottom. Buttons and menus are left out. */
export function cardText(components: readonly unknown[]): string {
  return components.flatMap((component) => textsIn(plain(component))).join("\n");
}

type Component = { content?: unknown; components?: unknown[]; component?: unknown; items?: unknown[] };

/** discord.js wraps what Discord sent. */
const plain = (component: unknown): Component =>
  (typeof (component as { toJSON?: unknown } | null)?.toJSON === "function" ? (component as { toJSON(): Component }).toJSON() : component) as Component;

function textsIn(component: Component | null | undefined): string[] {
  if (!component || typeof component !== "object") return [];
  const own = typeof component.content === "string" && component.content.trim() ? [component.content.trim()] : [];
  const inside = [...(component.components ?? []), ...(component.component ? [component.component] : []), ...(component.items ?? [])];
  return [...own, ...inside.flatMap((child) => textsIn(plain(child)))];
}

function pollText(poll: MessageLike["poll"]): string {
  if (!poll) return "";
  const answers = [...poll.answers.values()].map(({ text, voteCount }) => `- ${text ?? "?"}${voteCount ? ` (${voteCount})` : ""}`);
  return [`[Poll: ${poll.question.text ?? ""}]`, ...answers].join("\n");
}
