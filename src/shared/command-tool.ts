// ---------------------------------------------------------------------------
// Tools that are a program of the operator
//
// For agents that get no shell: guests' assistants and agents with a profile. Each is
// a fixed program with fixed arguments. The model only supplies values, which are
// checked here and passed as JSON on stdin, so they can never become arguments or
// shell text. What the program has to be able to trust, such as who is asking, comes
// in its environment.
// ---------------------------------------------------------------------------

import { z } from "zod";
import type { CommandTool } from "./command-spec.js";
import { runProgram, type ProgramLimits, type ProgramResult } from "./run-program.js";

export type ToolResult = ProgramResult;
export type ToolLimits = ProgramLimits;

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
export async function runCommandTool(tool: CommandTool, input: unknown, facts: Record<string, string>, limits: ToolLimits): Promise<ToolResult> {
  let payload: string;
  try {
    payload = JSON.stringify(parseToolInput(tool, input));
  } catch (err) {
    const detail = err instanceof z.ZodError ? z.prettifyError(err) : String(err);
    return { ok: false, text: `Invalid input: ${detail}`.slice(0, ERROR_CHARS) };
  }
  return runProgram(tool.command, toolEnv(facts), payload, limits);
}
