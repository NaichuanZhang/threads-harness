// ---------------------------------------------------------------------------
// Question forms (ask_form tool)
//
// ask_user asks one thing. A form asks up to five at once, in a Discord pop-up
// with text, choices, checkboxes, files and pickers. Discord only opens a
// pop-up when somebody clicks, so the bot posts a card with an Answer button.
//
// This file is pure: what the card and the pop-up look like, and what an answer
// says. The question behind it (waiting, timing out, cancelling) is an ordinary
// one of questions.ts.
// ---------------------------------------------------------------------------

import { ButtonStyle, ComponentType, TextInputStyle, type ModalSubmitFields } from "discord.js";
import { z } from "zod";
import { QUESTION_CUSTOM_ID_PREFIX } from "./questions.js";

export const MAX_FORM_FIELDS = 5;
const MAX_TITLE_CHARS = 45;
const MAX_LABEL_CHARS = 45;
const MAX_HINT_CHARS = 100;
const MAX_OPTION_CHARS = 100;
/** Up to here choices are shown open, as radio buttons or checkboxes. More go into a menu. */
const MAX_OPEN_OPTIONS = 10;
const MIN_RADIO_OPTIONS = 2;
const MAX_MENU_OPTIONS = 25;
const MAX_FILES = 10;
/** Discord's limits for one field of an embed, and for all the text in it. */
const MAX_CARD_VALUE_CHARS = 1024;
const MAX_CARD_CHARS = 6000;
const MAX_CARD_TEXT_CHARS = 2000;
const CARD_COLOR = 0x5865f2;

export const FORM_FIELD_TYPES = [
  "text", "paragraph", "choice", "choices", "checkbox", "files", "user", "role", "channel", "color",
] as const;
type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

const isChoice = (type: FormFieldType): boolean => type === "choice" || type === "choices";

export const formFieldSchema = z
  .object({
    label: z.string().trim().min(1).max(MAX_LABEL_CHARS).describe(`What is asked, max ${MAX_LABEL_CHARS} characters`),
    type: z.enum(FORM_FIELD_TYPES).describe(
      "text: one line. paragraph: long text. choice: pick one option. choices: pick several. checkbox: yes or no. files: uploads. user, role, channel: pick from this server. color: a color.",
    ),
    hint: z.string().trim().max(MAX_HINT_CHARS).optional().describe(`Small text under the label, max ${MAX_HINT_CHARS} characters`),
    options: z
      .array(z.string().trim().min(1).max(MAX_OPTION_CHARS))
      .max(MAX_MENU_OPTIONS)
      .optional()
      .describe(`For choice and choices: up to ${MAX_MENU_OPTIONS}`),
    required: z.boolean().optional().describe("Default true. A checkbox is never required"),
  })
  .refine((field) => !isChoice(field.type) || (field.options?.length ?? 0) > 0, {
    message: "A field of type choice or choices needs options",
  });

export const formSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  text: z.string().trim().max(MAX_CARD_TEXT_CHARS).optional(),
  fields: z.array(formFieldSchema).min(1).max(MAX_FORM_FIELDS),
});

export type FormField = z.infer<typeof formFieldSchema>;
export type FormSpec = z.infer<typeof formSchema>;

export interface FormFile {
  name: string;
  url: string;
  size?: number;
  contentType?: string | null;
}

/** What somebody entered in one field. `value` is null when it was left empty. */
export interface FormAnswer {
  label: string;
  value: string | string[] | boolean | null;
  files?: FormFile[];
}

// ---------------------------------------------------------------------------
// Custom ids
// ---------------------------------------------------------------------------

export type FormAction = "open" | "form";

export const encodeFormCustomId = (questionId: string, action: FormAction): string =>
  `${QUESTION_CUSTOM_ID_PREFIX}:${questionId}:${action}`;

export function parseFormCustomId(customId: string): { questionId: string; action: FormAction } | null {
  const [prefix, questionId, action, ...rest] = customId.split(":");
  if (prefix !== QUESTION_CUSTOM_ID_PREFIX || !questionId || rest.length > 0) return null;
  return action === "open" || action === "form" ? { questionId, action } : null;
}

const fieldId = (index: number): string => `f${index}`;

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

export function renderFormCard(form: FormSpec, questionId: string, footer: string) {
  const asked = form.fields.map((field) => `• ${field.label}${field.required === false ? " (optional)" : ""}`);
  return {
    embeds: [{
      color: CARD_COLOR,
      title: `📝 ${form.title}`,
      description: [form.text, asked.join("\n")].filter(Boolean).join("\n\n"),
      footer: { text: footer },
    }],
    components: [{
      type: ComponentType.ActionRow,
      components: [{
        type: ComponentType.Button,
        style: ButtonStyle.Primary,
        label: "Answer",
        custom_id: encodeFormCustomId(questionId, "open"),
      }],
    }],
  };
}

/** The card once it is over: what was entered, or why nothing was, and no button. */
export function renderClosedFormCard(form: FormSpec, footer: string, answers: readonly FormAnswer[] = []) {
  const title = `📝 ${form.title}`;
  const taken = [title, form.text ?? "", footer, ...answers.map((answer) => answer.label)].join("").length;
  const longest = Math.min(MAX_CARD_VALUE_CHARS, Math.floor((MAX_CARD_CHARS - taken) / Math.max(1, answers.length)));
  const fields = answers.map((answer) => ({ name: answer.label, value: clip(answerText(answer), longest) }));
  return {
    embeds: [{
      color: CARD_COLOR,
      title,
      ...(form.text ? { description: form.text } : {}),
      ...(fields.length > 0 ? { fields } : {}),
      footer: { text: footer },
    }],
    components: [],
  };
}

// ---------------------------------------------------------------------------
// The pop-up
// ---------------------------------------------------------------------------

export function renderFormModal(form: FormSpec, questionId: string) {
  return {
    custom_id: encodeFormCustomId(questionId, "form"),
    title: form.title,
    components: form.fields.map((field, index) => ({
      type: ComponentType.Label,
      label: field.label,
      ...(field.hint ? { description: field.hint } : {}),
      component: { ...renderInput(field), custom_id: fieldId(index) },
    })),
  };
}

function renderInput(field: FormField): Record<string, unknown> {
  const required = field.required !== false;
  const options = (field.options ?? []).map((label, index) => ({ label, value: String(index) }));
  const least = required ? 1 : 0;
  switch (field.type) {
    case "text":
      return { type: ComponentType.TextInput, style: TextInputStyle.Short, required };
    case "paragraph":
      return { type: ComponentType.TextInput, style: TextInputStyle.Paragraph, required };
    case "choice":
      return options.length >= MIN_RADIO_OPTIONS && options.length <= MAX_OPEN_OPTIONS
        ? { type: ComponentType.RadioGroup, options, required }
        : { type: ComponentType.StringSelect, options, required };
    case "choices":
      return {
        type: options.length <= MAX_OPEN_OPTIONS ? ComponentType.CheckboxGroup : ComponentType.StringSelect,
        options, required, min_values: least, max_values: options.length,
      };
    case "checkbox":
      return { type: ComponentType.Checkbox };
    case "files":
      return { type: ComponentType.FileUpload, required, min_values: least, max_values: MAX_FILES };
    case "user":
      return { type: ComponentType.UserSelect, required };
    case "role":
      return { type: ComponentType.RoleSelect, required };
    case "channel":
      return { type: ComponentType.ChannelSelect, required };
    case "color":
      return { type: ComponentType.ColorPicker, required };
  }
}

// ---------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------

export function readFormAnswers(form: FormSpec, submitted: ModalSubmitFields): FormAnswer[] {
  return form.fields.map((field, index) => ({ label: field.label, ...readField(field, fieldId(index), submitted) }));
}

function readField(field: FormField, id: string, submitted: ModalSubmitFields): Omit<FormAnswer, "label"> {
  const options = field.options ?? [];
  const chosen = (values: readonly string[] | null | undefined): string[] =>
    (values ?? []).flatMap((value) => options[Number(value)] ?? []);
  const asked = renderInput(field).type;

  switch (field.type) {
    case "text":
    case "paragraph":
      return { value: submitted.getTextInputValue(id).trim() || null };
    case "choice": {
      const value = asked === ComponentType.RadioGroup ? submitted.getRadioGroup(id) : submitted.getStringSelectValues(id)[0];
      return { value: chosen(value == null ? [] : [value])[0] ?? null };
    }
    case "choices": {
      const values = asked === ComponentType.CheckboxGroup ? submitted.getCheckboxGroup(id) : submitted.getStringSelectValues(id);
      return { value: orNull(chosen(values)) };
    }
    case "checkbox":
      return { value: submitted.getCheckbox(id) === true };
    case "files": {
      const files = [...(submitted.getUploadedFiles(id)?.values() ?? [])].map(({ name, url, size, contentType }) => ({ name, url, size, contentType }));
      return { value: orNull(files.map((file) => file.name)), files };
    }
    case "user": {
      const user = submitted.getSelectedUsers(id)?.first();
      return { value: user ? `<@${user.id}> (${user.username})` : null };
    }
    case "role": {
      const role = submitted.getSelectedRoles(id)?.first();
      return { value: role ? `<@&${role.id}> (${role.name})` : null };
    }
    case "channel": {
      const channel = submitted.getSelectedChannels(id)?.first();
      return { value: channel ? `<#${channel.id}> (${channel.name})` : null };
    }
    case "color": {
      const color = submitted.getField(id, ComponentType.ColorPicker).value;
      return { value: color == null ? null : `#${color.toString(16).padStart(6, "0")}` };
    }
  }
}

const orNull = (list: string[]): string[] | null => (list.length > 0 ? list : null);

/** One answer in words, for the card and for somebody whose form came too late. */
export function answerText({ value }: FormAnswer): string {
  if (value === null) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return Array.isArray(value) ? value.join(", ") : value;
}

export const answersText = (answers: readonly FormAnswer[]): string =>
  answers.map((answer) => `**${answer.label}:** ${answerText(answer)}`).join("\n");

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
