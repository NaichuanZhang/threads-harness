// Everything a Discord message says, as plain text for an agent. Messages of apps are often only
// an embed or a card, and a forward or a poll has no text of its own.

import { formatForwardedBlock, forwardChannelLabel, renderEmbed, snapshotsFromMessage } from "../bot/forwarded.js";

type MessageLike = {
  content?: string | null;
  embeds?: readonly Parameters<typeof renderEmbed>[0][];
  components?: readonly unknown[];
  poll?: { question: { text?: string | null }; answers: { values(): Iterable<{ text?: string | null; voteCount?: number }> } } | null;
};

export function messageText(message: MessageLike, { embeds = true } = {}): string {
  return [
    message.content?.trim(),
    ...(embeds ? message.embeds ?? [] : []).map(renderEmbed),
    cardText(message.components ?? []),
    pollText(message.poll),
    formatForwardedBlock(snapshotsFromMessage(message), { channelLabel: forwardChannelLabel(message) }),
  ].filter(Boolean).join("\n\n");
}

type HistoryMessage = MessageLike & {
  attachments?: { values(): Iterable<{ name?: string | null }> } | null;
  reactions?: { cache?: { values(): Iterable<{ count?: number | null; emoji: { name?: string | null } }> } } | null;
};

/** A message in the scrollback: as above, with the names of its files and how people reacted. */
export function historyText(message: HistoryMessage): string {
  const files = [...(message.attachments?.values() ?? [])].map((file) => file.name).filter(Boolean).join(", ");
  const reactions = [...(message.reactions?.cache?.values() ?? [])].map(({ emoji, count }) => `${emoji.name ?? "?"} ${count ?? 1}`).join(", ");
  // Beside text an embed is mostly the preview of a link in it.
  const text = messageText(message, { embeds: !message.content?.trim() });
  const words = text || (message.embeds?.length ? `[Embed x${message.embeds.length}]` : "");
  return [words, files && `[Attachments: ${files}]`, words || files ? reactions && `[Reactions: ${reactions}]` : ""].filter(Boolean).join("\n\n");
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
