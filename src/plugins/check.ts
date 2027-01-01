// What a plugin's check prints: the whole list of what is open.

import { z } from "zod";
import { oneLine, UNIT_MS, waitMs, type Span } from "../interface/fields.js";
import type { CheckResult } from "../interface/check-list.js";
import { runCommandTool } from "../shared/command-tool.js";
import { COMMAND_LIMITS } from "../sdk/command-server.js";
import type { Plugin } from "./manifest.js";
import { programOf } from "./programs.js";

const AGAIN: Span = [10 * UNIT_MS.m, 7 * UNIT_MS.d];
/** More than the limits below allow, also when each sign is written as "\\u770b". */
const OUTPUT_CHARS = 500_000;
const MOST_ITEMS = 100;

const printed = z
  .strictObject({
    text: z.string().trim().max(4000).default(""),
    items: z
      .array(z.strictObject({ id: oneLine(100), text: oneLine(500) }))
      .max(MOST_ITEMS, `more than ${MOST_ITEMS}. Print those that have been open longest, or the others seem done`)
      .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, "two items have the same id"),
    // Often the agent is done and a person is not, for example with a pull request.
    againAfter: z.string().default("4h").refine((text) => waitMs(text, AGAIN) !== undefined, 'must be a time such as "30m", "4h" or "1d", from 10m to 7d'),
    tries: z.number().int().min(1).max(10).default(2),
  })
  .refine(({ text, items }) => text !== "" || items.length === 0, { path: ["text"], message: "is missing. It says what to do about the items" });

/** Throws with what is wrong, for whoever wrote it. */
export function readResult(text: string): CheckResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    const start = text.trim().slice(0, 60);
    throw new Error(start ? `It printed no JSON: ${start}` : 'It printed nothing. With nothing open it has to print {"items": []}');
  }
  const { success, data, error } = printed.safeParse(json);
  if (!success) throw new Error(`What it printed is not right: ${error.issues[0]!.path.join(".") || "all of it"}: ${error.issues[0]!.message}`);
  return { text: data.text, items: data.items, againAfterMs: waitMs(data.againAfter, AGAIN)!, maxTries: data.tries };
}

/** Run it once, as a tool runs. Throws with why it failed. */
export async function runCheck(plugin: Plugin, env: Record<string, string>): Promise<CheckResult> {
  if (!plugin.check) throw new Error("It has no check");
  const program = { name: "check", description: "", input: {}, command: programOf(plugin.check.command) };
  const { ok, text } = await runCommandTool(program, {}, env, { ...COMMAND_LIMITS, outputChars: OUTPUT_CHARS, cwd: plugin.dir });
  if (!ok) throw new Error(text || "It failed without a word");
  if (/\n… cut after [\d,]+ characters$/.test(text)) throw new Error(`It printed more than ${OUTPUT_CHARS.toLocaleString("en-US")} characters`);
  return readResult(text);
}
