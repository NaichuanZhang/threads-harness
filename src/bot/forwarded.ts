/**
 * Forwarded messages.
 *
 * A Discord forward carries its payload in `message.messageSnapshots`, not in
 * `message.content` / `message.attachments` (both are empty on a bare
 * forward), so without this the bot saw nothing. Pure: takes plain shapes so
 * it is testable without discord.js objects. Discord does not expose the
 * original author of a forwarded message, so none is rendered.
 */

export const FORWARD_MAX_CHARS = 4000;

export interface ForwardEmbedLike {
  title?: string | null;
  description?: string | null;
  url?: string | null;
  fields?: readonly { name: string; value: string }[] | null;
}

export interface ForwardAttachmentLike {
  name: string | null;
  url: string;
  size: number;
  contentType: string | null;
}

export interface ForwardSnapshotLike {
  content?: string | null;
  createdTimestamp?: number | null;
  embeds?: readonly ForwardEmbedLike[] | null;
  attachments?: readonly ForwardAttachmentLike[] | null;
}

export interface ForwardContext {
  /** Human label for where the original lived, e.g. "#general". */
  channelLabel?: string | null;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… [truncated ${s.length - max} chars]` : s;
}

export function renderEmbed(e: ForwardEmbedLike): string {
  const parts: string[] = [];
  const head = [e.title, e.description].filter(Boolean).join(" — ");
  if (head) parts.push(head);
  for (const f of e.fields ?? []) {
    if (f?.name || f?.value) parts.push(`${f.name}: ${f.value}`);
  }
  if (e.url) parts.push(e.url);
  return parts.length ? `[Embed: ${parts.join(" — ")}]` : "";
}

/** Render one snapshot, or "" when it carries nothing. */
export function formatSnapshot(
  snap: ForwardSnapshotLike,
  ctx: ForwardContext = {},
  maxChars = FORWARD_MAX_CHARS,
): string {
  const body: string[] = [];
  const content = (snap.content ?? "").trim();
  if (content) body.push(content);
  for (const e of snap.embeds ?? []) {
    const r = renderEmbed(e);
    if (r) body.push(r);
  }
  const names = (snap.attachments ?? []).map((a) => a.name).filter(Boolean);
  if (names.length) body.push(`[Forwarded attachments: ${names.join(", ")}]`);
  if (!body.length) return "";

  const meta: string[] = [];
  if (snap.createdTimestamp) meta.push(`originally sent ${new Date(snap.createdTimestamp).toISOString()}`);
  if (ctx.channelLabel) meta.push(`from ${ctx.channelLabel}`);
  const header = `[Forwarded message${meta.length ? ` — ${meta.join(", ")}` : ""}]`;
  return `${header}\n${truncate(body.join("\n"), maxChars)}\n[End forwarded message]`;
}

/** Render every snapshot; "" when none carry anything. */
export function formatForwardedBlock(
  snaps: readonly ForwardSnapshotLike[],
  ctx: ForwardContext = {},
  maxChars = FORWARD_MAX_CHARS,
): string {
  return snaps
    .map((s) => formatSnapshot(s, ctx, maxChars))
    .filter(Boolean)
    .join("\n\n");
}

/** All attachments across snapshots. */
export function forwardedAttachments(snaps: readonly ForwardSnapshotLike[]): ForwardAttachmentLike[] {
  return snaps.flatMap((s) => [...(s.attachments ?? [])]);
}

/** Short plain text for a thread name when the forward is the whole message. */
export function forwardedTitleText(snaps: readonly ForwardSnapshotLike[]): string {
  for (const s of snaps) {
    const c = (s.content ?? "").trim();
    if (c) return c;
    for (const e of s.embeds ?? []) {
      const t = (e.title || e.description || "").trim();
      if (t) return t;
    }
  }
  return "";
}

/**
 * Adapt a discord.js message's `messageSnapshots` (a Collection of
 * Message-like objects) into plain snapshots. Never throws.
 */
export function snapshotsFromMessage(message: any): ForwardSnapshotLike[] {
  try {
    const coll = message?.messageSnapshots;
    if (!coll || typeof coll.values !== "function" || !coll.size) return [];
    return [...coll.values()].map((m: any) => ({
      content: m?.content ?? "",
      createdTimestamp: m?.createdTimestamp ?? null,
      embeds: (m?.embeds ?? []).map((e: any) => ({
        title: e?.title ?? null,
        description: e?.description ?? null,
        url: e?.url ?? null,
        fields: (e?.fields ?? []).map((f: any) => ({ name: String(f?.name ?? ""), value: String(f?.value ?? "") })),
      })),
      attachments: m?.attachments && typeof m.attachments.values === "function"
        ? [...m.attachments.values()].map((a: any) => ({
            name: a?.name ?? null,
            url: a?.url ?? "",
            size: a?.size ?? 0,
            contentType: a?.contentType ?? null,
          }))
        : [],
    }));
  } catch {
    return [];
  }
}

/** Label for where the forwarded message came from, from the reference. */
export function forwardChannelLabel(message: any): string | null {
  try {
    const chId = message?.reference?.channelId;
    if (!chId) return null;
    const ch = message?.client?.channels?.cache?.get?.(chId);
    if (ch && "name" in ch && ch.name) return `#${ch.name}`;
    return `<#${chId}>`;
  } catch {
    return null;
  }
}
