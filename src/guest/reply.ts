// ---------------------------------------------------------------------------
// What guest threads and guest servers have in common
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Message } from "discord.js";
import { isUserAllowed } from "../shared/access.js";
import { DATA_DIR } from "../shared/paths.js";
import type { GuestThreadMessage } from "./turn.js";

export const HISTORY_MESSAGES = 20;
const DISCORD_CHARS = 2000;

/** As much of a text as fits in one Discord message. */
export const fitted = (text: string): string => (text.length > DISCORD_CHARS ? `${text.slice(0, DISCORD_CHARS - 1)}…` : text);

export async function reply(message: Message, content: string): Promise<Message> {
  return message.reply({
    content: fitted(content),
    // Model text must not be able to ping anyone but the person it answers.
    allowedMentions: { parse: [], repliedUser: true },
  });
}

/** Who somebody is to the assistant. From the id, never from the name. */
export function roleOf(authorId: string, guestIds: readonly string[], botId: string): GuestThreadMessage["role"] {
  if (authorId === botId) return "assistant";
  if (guestIds.includes(authorId)) return "guest";
  return isUserAllowed(authorId) ? "operator" : "other";
}

export const withBotNamed = (text: string, botId: string): string =>
  text.replaceAll(`<@${botId}>`, "@assistant").replaceAll(`<@!${botId}>`, "@assistant");

/**
 * The operator's instructions. Read every time, so an edit applies at once. A missing
 * file throws: better an error than answering guests without them.
 */
export function readOperatorPrompt(promptFile: string): string {
  const prompt = readFileSync(resolve(DATA_DIR, promptFile), "utf8");
  if (!prompt.trim()) throw new Error(`${promptFile} is empty`);
  return prompt;
}
