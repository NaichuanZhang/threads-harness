// ---------------------------------------------------------------------------
// Cards (send_card tool)
//
// A message with a layout: a colored bar, sections with a button or a picture
// beside them, a gallery, files, and details that fold away. Made of Discord's
// components, which replace the text of a message: a card has no `content`.
// ---------------------------------------------------------------------------

import { statSync } from "node:fs";
import path from "node:path";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import { z } from "zod";
import { sanitizeAttachmentName } from "../sdk/attachments.js";
import { ensureThread, formatFileSize, generateThreadName, isGuildTextChannel, uploadLimitBytes } from "../shared/discord-utils.js";
import { cardText } from "../shared/message-text.js";

/** Discord's limits for one message of this kind. */
const MAX_TEXT_CHARS = 4000;
const MAX_COMPONENTS = 40;
const MAX_LABEL_CHARS = 80;
const MAX_URL_CHARS = 512;
const MAX_DETAIL_CHARS = 100;
const MAX_DETAILS = 10;
const MAX_IMAGES = 10;
const MAX_LINKS = 5;
const MAX_SECTIONS = 8;
/** Pictures and files from disk together: a message takes that many. */
const MAX_UPLOADS = 10;
/** Discord's limit for all of a message, where it does not take larger files anyway. */
const MAX_REQUEST_BYTES = 25 * 1024 * 1024;

const COLORS = { green: 0x57f287, red: 0xed4245, yellow: 0xfee75c, blue: 0x5865f2, gray: 0x99aab5 } as const;
const COLOR_NAMES = Object.keys(COLORS) as [keyof typeof COLORS];

const text = z.string().trim().min(1);
const link = z.object({ label: text.max(MAX_LABEL_CHARS), url: z.url({ protocol: /^https?$/ }).max(MAX_URL_CHARS) });
const picture = text.describe("Absolute path on disk, or an https URL");

export const cardSchema = z.object({
  title: text.max(200).optional(),
  text: text.optional().describe("Discord markdown"),
  color: z.enum(COLOR_NAMES).optional().describe("The bar at the left, for example green for done and red for failed"),
  sections: z
    .array(
      z.object({ text, link: link.optional(), image: picture.optional() })
        .refine((section) => !section.link || !section.image, "has room for a link or an image, not for both"),
    )
    .max(MAX_SECTIONS)
    .optional()
    .describe("Blocks of text, each with a link button or a small picture beside it, not both"),
  images: z.array(picture).max(MAX_IMAGES).optional().describe("Shown large, as a gallery"),
  details: z
    .array(z.object({
      label: text.max(MAX_DETAIL_CHARS),
      note: text.max(MAX_DETAIL_CHARS).optional().describe("Small text under the label"),
      text,
      open: z.boolean().optional().describe("Start unfolded"),
    }))
    .max(MAX_DETAILS)
    .optional()
    .describe("Folded away until somebody clicks the label. For logs, diffs, lists, sources"),
  files: z.array(text).max(MAX_UPLOADS).optional().describe("Absolute paths of files to attach"),
  links: z.array(link).max(MAX_LINKS).optional().describe("Link buttons at the bottom"),
});

export type Card = z.infer<typeof cardSchema>;
type Component = { type: ComponentType; components?: Component[]; items?: { components: Component[] }[]; [key: string]: unknown };
type Upload = { attachment: string; name: string };

const isUrl = (source: string): boolean => /^https?:\/\//i.test(source);

/** One name per file on disk: a card refers to its files by name. */
export function uploadsOf(card: Card): Upload[] {
  const sources = [...(card.sections ?? []).flatMap((section) => section.image ?? []), ...(card.images ?? []), ...(card.files ?? [])];
  const paths = [...new Set(sources.filter((source) => !isUrl(source)))];
  const names = paths.map((file) => sanitizeAttachmentName(path.basename(file)));
  return paths.map((file, i) => ({ attachment: file, name: names.indexOf(names[i]) === i ? names[i] : `${i}-${names[i]}` }));
}

export function renderCard(card: Card, uploads: readonly Upload[] = uploadsOf(card)): Component[] {
  const source = (from: string) => ({ url: isUrl(from) ? from : `attachment://${uploads.find((upload) => upload.attachment === from)?.name}` });
  const words = (content: string): Component => ({ type: ComponentType.TextDisplay, content });
  const button = ({ label, url }: z.infer<typeof link>): Component => ({ type: ComponentType.Button, style: ButtonStyle.Link, label, url });
  const head = [card.title && `## ${card.title}`, card.text].filter(Boolean).join("\n");

  const parts: Component[] = [
    ...(head ? [words(head)] : []),
    ...(card.sections ?? []).map((section): Component => {
      if (!section.link && !section.image) return words(section.text);
      const accessory = section.link ? button(section.link) : { type: ComponentType.Thumbnail, media: source(section.image!) };
      return { type: ComponentType.Section, components: [words(section.text)], accessory };
    }),
    ...(card.images?.length ? [{ type: ComponentType.MediaGallery, items: card.images.map((image) => ({ media: source(image) })) } as unknown as Component] : []),
    ...(card.details?.length ? [{
      type: ComponentType.Collapsible,
      items: card.details.map(({ label, note, text: body, open }) => ({
        label, ...(note ? { description: note } : {}), ...(open ? { expanded: true } : {}), components: [words(body)],
      })),
    }] : []),
    ...(card.files ?? []).map((file): Component => ({ type: ComponentType.File, file: source(file) })),
    ...(card.links?.length ? [{ type: ComponentType.ActionRow, components: card.links.map(button) }] : []),
  ];
  return [{ type: ComponentType.Container, ...(card.color ? { accent_color: COLORS[card.color] } : {}), components: parts }];
}

/** Why Discord would refuse this card, or null. */
export function cardProblem(card: Card, uploads: readonly Upload[], maxBytes: number): string | null {
  const [container] = renderCard(card, uploads);
  if (container.components!.length === 0) return "The card is empty";
  const chars = cardText([container]).length;
  if (chars > MAX_TEXT_CHARS) {
    return `The card has ${chars} characters of text and Discord takes ${MAX_TEXT_CHARS}, the folded details included. Shorten it, or attach the long part as a file.`;
  }
  const count = countComponents(container);
  if (count > MAX_COMPONENTS) return `The card has ${count} parts and Discord takes ${MAX_COMPONENTS}. Leave some out.`;
  const address = card.files?.find(isUrl);
  if (address) return `files takes files on disk. Put ${address} in links or images`;
  if (uploads.length > MAX_UPLOADS) return `The card has ${uploads.length} pictures and files from disk and Discord takes ${MAX_UPLOADS}. Leave some out.`;
  return uploadProblem(uploads, maxBytes);
}

function uploadProblem(uploads: readonly Upload[], maxBytes: number): string | null {
  let total = 0;
  for (const { attachment } of uploads) {
    if (!path.isAbsolute(attachment)) return `Not an absolute path or an http(s) URL: ${attachment}`;
    const file = statSync(attachment, { throwIfNoEntry: false });
    if (!file?.isFile()) return `File not found: ${attachment}`;
    if (file.size > maxBytes) return `File too large: ${attachment} (${formatFileSize(file.size)}). Discord takes ${formatFileSize(maxBytes)} here.`;
    total += file.size;
  }
  const most = Math.max(maxBytes, MAX_REQUEST_BYTES);
  return total > most ? `The files are too large together (${formatFileSize(total)}). Discord takes ${formatFileSize(most)} in one message.` : null;
}

function countComponents(component: Component): number {
  const inside = [...(component.components ?? []), ...(component.items ?? []).flatMap((item) => item.components ?? [])];
  return 1 + (component.accessory ? 1 : 0) + inside.reduce((sum, child) => sum + countComponents(child), 0);
}

type Client = { channels: { fetch(id: string): Promise<any> } };

export async function sendCard(client: Client, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const parsed = cardSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  const card = parsed.data;
  const channelId = String(input.channel_id ?? "");
  const channel = await client.channels.fetch(channelId);
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  const files = uploadsOf(card);
  const problem = cardProblem(card, files, uploadLimitBytes(channel));
  if (problem) return { error: problem };

  // As send_message: what the bot has to say in a channel goes into a thread there.
  const inChannel = isGuildTextChannel(channel);
  const target = inChannel ? await ensureThread(channel, generateThreadName(card.title ?? card.text ?? "Card"), "agent:send_card") : channel;
  const sent = await target.send({ flags: MessageFlags.IsComponentsV2, components: renderCard(card, files), files }).catch(async (err: unknown) => {
    // Nobody needs a thread with nothing in it, and the next try makes one more.
    if (inChannel) await target.delete().catch(() => {});
    throw err;
  });
  return {
    success: true,
    message_id: sent.id,
    channel_id: target.id ?? channelId,
    ...(inChannel ? { thread_id: target.id, parent_channel_id: channelId } : {}),
  };
}
