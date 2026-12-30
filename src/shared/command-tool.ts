// ---------------------------------------------------------------------------
// Tools that are a program of the operator
//
// For agents that get no shell: guests' assistants and agents with a profile. Each is
// a fixed program with fixed arguments. The model only supplies values, which are
// checked here and passed as JSON on stdin, so they can never become arguments or
// shell text. What the program has to be able to trust, such as who is asking, comes
// in its environment.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { z } from "zod";

/** One input. Deliberately small: enough to validate what the model sends. */
const toolInput = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("string"),
    description: z.string().default(""),
    enum: z.array(z.string().min(1)).min(1).optional(),
    maxLength: z.number().int().positive().max(4000).default(500),
    optional: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal("integer"),
    description: z.string().default(""),
    min: z.number().int().default(0),
    max: z.number().int().default(1_000_000),
    optional: z.boolean().default(false),
  }),
]);

export const commandToolSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "lowercase letters, digits and _"),
  description: z.string().min(1),
  /** Program and fixed arguments. Never a shell line; the model's input arrives as JSON on stdin. */
  command: z.array(z.string().min(1)).min(1),
  input: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), toolInput).default({}),
});

export type CommandTool = z.infer<typeof commandToolSchema>;

export interface ToolResult {
  ok: boolean;
  text: string;
}

export interface ToolLimits {
  timeoutMs: number;
  outputChars: number;
}

const ERROR_CHARS = 500;
/** Enough to run, and none of the bot's secrets. */
const PLAIN = ["PATH", "HOME", "LANG", "TZ"];

/** The input as zod knows it, by name. */
export function inputShape(tool: CommandTool): Record<string, z.ZodType> {
  return Object.fromEntries(
    Object.entries(tool.input).map(([name, spec]) => {
      const base: z.ZodType =
        spec.type === "integer"
          ? z.number().int().min(spec.min).max(spec.max)
          : spec.enum
            ? z.enum(spec.enum as [string, ...string[]])
            : z.string().max(spec.maxLength);
      return [name, (spec.optional ? base.optional() : base).describe(spec.description)];
    }),
  );
}

/** Check the model's input against the configured spec. Throws on anything else. */
export function parseToolInput(tool: CommandTool, input: unknown): Record<string, unknown> {
  return z.strictObject(inputShape(tool)).parse(input ?? {});
}

/** What the program sees: the facts about the request, and enough to run. */
export function toolEnv(facts: Record<string, string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { ...Object.fromEntries(PLAIN.flatMap((name) => (source[name] ? [[name, source[name]]] : []))), ...facts };
}

/** Run one. Never throws; failures come back as text for the model. */
export async function runCommandTool(tool: CommandTool, input: unknown, facts: Record<string, string>, { timeoutMs, outputChars }: ToolLimits): Promise<ToolResult> {
  let payload: string;
  try {
    payload = JSON.stringify(parseToolInput(tool, input));
  } catch (err) {
    const detail = err instanceof z.ZodError ? z.prettifyError(err) : String(err);
    return { ok: false, text: `Invalid input: ${detail}`.slice(0, ERROR_CHARS) };
  }
  const [program, ...args] = tool.command as [string, ...string[]];
  return new Promise((resolve) => {
    const child = execFile(program, args, { env: toolEnv(facts), timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = stderr.trim() || stdout.trim() || "the tool failed";
        resolve({ ok: false, text: detail.slice(0, ERROR_CHARS) });
      } else {
        resolve({ ok: true, text: stdout.trim().slice(0, outputChars) });
      }
    });
    // A program that never reads stdin closes the pipe; that is not a failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(payload);
  });
}
