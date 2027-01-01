// What an app wants to post, and how Discord is told. Pure.

import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ButtonStyle, ComponentType } from "discord.js";
import { z } from "zod";
import { placeSchema } from "./request.js";

const MAX_TEXT = 2000;
/** Rows of buttons and menus on one message, and buttons in a row. */
const MAX_ROWS = 5;
const PER_ROW = 5;
/** What somebody can type into a text box. */
export const MAX_TYPED = 4000;

const userId = z.string().regex(/^\d{15,22}$/, "must be the id of a user");
const controlId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "must be letters, digits, _ and -, at most 40");

const button = z.strictObject({
  id: controlId,
  label: z.string().trim().min(1).max(80),
  color: z.enum(["blue", "green", "red", "gray"]).default("gray"),
  /** Opens a text box with this question first. */
  ask: z.string().trim().min(1).max(45).optional(),
});

const menu = z.strictObject({
  id: controlId,
  label: z.string().trim().min(1).max(150).optional(),
  options: z.array(z.strictObject({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(100), hint: z.string().trim().min(1).max(100).optional(), chosen: z.boolean().optional() })).min(1).max(25),
  /** Takes several. */
  many: z.boolean().default(false),
});

const WHO = ["operator", "allowed", "anyone"] as const;

const notice = z.string().trim().min(1).max(300);
/** What the bot says by itself to whoever uses a button or menu. */
const notices = z.strictObject({
  notYours: notice.default("This is not for you."),
  busy: notice.default("One moment, the last click is still being worked on. Then try again."),
  noAnswer: notice.default("There was no answer. Look whether something happened before you try again."),
  closed: notice.default("This does not work any more."),
});

const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;

export const messageSchema = z
  .strictObject({
    place: placeSchema,
    text: z.string().max(MAX_TEXT, `is over ${MAX_TEXT} characters, the most Discord takes in one message`).default(""),
    /** Absolute paths on this machine. */
    files: z.array(z.string().refine(isAbsolute, "must be a full path")).max(10).default([]),
    /** Who is notified. A name in the text alone notifies nobody. */
    mention: z.array(userId).max(20).default([]),
    silent: z.boolean().default(false),
    /** What Discord shows below a message about the links in it. */
    previews: z.boolean().default(true),
    replyTo: z.string().regex(/^\d{15,22}$/, "must be the id of a message").optional(),
    /** Opens a thread of this name with the message. */
    thread: z.string().trim().min(1).max(100).optional(),
    buttons: z.array(button).max(MAX_ROWS * PER_ROW).default([]),
    menus: z.array(menu).max(MAX_ROWS).default([]),
    /** Who may use the buttons and menus. */
    for: z.array(z.union([z.enum(WHO), userId])).min(1).max(50).default(["allowed"]),
    notices: notices.prefault({}),
  })
  .refine(({ text, files }) => text.trim() !== "" || files.length > 0, { path: ["text"], error: "there is nothing to send: it needs a text or a file" })
  .refine((spec) => contentOf(spec).length <= MAX_TEXT, { path: ["text"], error: `is over ${MAX_TEXT} characters together with the people in "mention"` })
  .refine(({ buttons, menus }) => Math.ceil(buttons.length / PER_ROW) + menus.length <= MAX_ROWS, { path: ["buttons"], error: `Discord shows ${MAX_ROWS} rows: a menu takes one, and so do ${PER_ROW} buttons` })
  .refine(({ buttons, menus }) => unique([...buttons, ...menus].map(({ id }) => id)), { path: ["buttons"], error: "two of the buttons and menus have the same id" })
  .refine(({ menus }) => menus.every(({ options }) => unique(options.map(({ id }) => id))), { path: ["menus"], error: "two options of a menu have the same id" })
  .refine(({ menus }) => menus.every(({ many, options }) => many || options.filter(({ chosen }) => chosen).length <= 1), { path: ["menus"], error: 'only a menu with "many" can have several options chosen' })
  .refine(({ replyTo, thread }) => !(replyTo && thread), { path: ["thread"], error: "a reply cannot open a thread" });

export type MessageSpec = z.infer<typeof messageSchema>;

export const hasControls = ({ buttons, menus }: MessageSpec): boolean => buttons.length + menus.length > 0;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export const isSame = (a: MessageSpec, b: MessageSpec): boolean => isDeepStrictEqual(a, b);
export const hasSameControls = (a: MessageSpec, b: MessageSpec): boolean => same([a.buttons, a.menus], [b.buttons, b.menus]);

/** What cannot change once Discord has the message. Undefined: the rest can. */
export function whatIsFixed(before: MessageSpec, after: MessageSpec): string | undefined {
  return (["place", "files", "replyTo", "thread"] as const).find((field) => !same(before[field], after[field]));
}

/** With everybody who is to be notified in it. */
export function contentOf({ text, mention }: { text: string; mention: readonly string[] }): string {
  const missing = mention.filter((id) => !text.includes(`<@${id}>`)).map((id) => `<@${id}>`);
  return [missing.join(" "), text].filter(Boolean).join(" ");
}

const COLORS = { blue: ButtonStyle.Primary, green: ButtonStyle.Success, red: ButtonStyle.Danger, gray: ButtonStyle.Secondary } as const;

const PREFIX = "app:";
export const isAppCustomId = (customId: string): boolean => customId.startsWith(PREFIX);

/** `app:<number of the message in our own list>:<id of the button>` */
export function readCustomId(customId: string): { n: number; control: string } | undefined {
  const [, n, control] = /^app:(\d+):([A-Za-z0-9_-]+)$/.exec(customId) ?? [];
  return control ? { n: Number(n), control } : undefined;
}

/** The buttons and menus for Discord. `used`: the one that ended it, so that none of them works any more. */
export function rowsOf({ buttons, menus }: MessageSpec, n: number, used?: string | null): object[] {
  const isOver = used != null;
  const rows = Array.from({ length: Math.ceil(buttons.length / PER_ROW) }, (_, i) => buttons.slice(i * PER_ROW, (i + 1) * PER_ROW));
  const inRow = (components: object[]) => ({ type: ComponentType.ActionRow, components });
  return [
    ...menus.map(({ id, label, options, many }) =>
      inRow([{
        type: ComponentType.StringSelect, custom_id: `${PREFIX}${n}:${id}`, disabled: isOver, ...(label ? { placeholder: label } : {}),
        min_values: 1, max_values: many ? options.length : 1,
        options: options.map((option) => ({ value: option.id, label: option.label, ...(option.hint ? { description: option.hint } : {}), ...(option.chosen ? { default: true } : {}) })),
      }])),
    ...rows.map((row) =>
      inRow(row.map(({ id, label, color }) => ({
        type: ComponentType.Button, custom_id: `${PREFIX}${n}:${id}`, label, disabled: isOver,
        style: isOver && id !== used ? ButtonStyle.Secondary : COLORS[color],
      })))),
  ];
}
