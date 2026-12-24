// ---------------------------------------------------------------------------
// Guest threads — operator-defined tools
//
// The limited assistant has no built-in tools. It gets exactly the commands the
// operator lists in data/config.json, each a fixed program with fixed
// arguments. The model only supplies values, which are validated here and
// passed as JSON on stdin, so they can never become arguments or shell text.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { GuestTool } from "../shared/config.js";

export const GUEST_TOOL_TIMEOUT_MS = 30_000;
const OUTPUT_CHARS = 2000;
const ERROR_CHARS = 500;

/** Facts about the request, from Discord rather than from the model. */
export interface GuestToolContext {
  threadId: string;
  userId: string;
  messageId: string;
}

export interface GuestToolResult {
  ok: boolean;
  text: string;
}

export function toolDefinition(tool: GuestTool): Anthropic.Tool {
  const properties: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(tool.input)) {
    properties[name] =
      spec.type === "string"
        ? { type: "string", description: spec.description, maxLength: spec.maxLength, ...(spec.enum ? { enum: spec.enum } : {}) }
        : { type: "integer", description: spec.description, minimum: spec.min, maximum: spec.max };
  }
  return {
    name: tool.name,
    description: tool.description,
    input_schema: {
      type: "object",
      properties,
      required: Object.entries(tool.input).filter(([, spec]) => !spec.optional).map(([name]) => name),
      additionalProperties: false,
    },
  };
}

/** Check the model's input against the configured spec. Throws on anything else. */
export function parseToolInput(tool: GuestTool, input: unknown): Record<string, unknown> {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, spec] of Object.entries(tool.input)) {
    const base: z.ZodType =
      spec.type === "integer"
        ? z.number().int().min(spec.min).max(spec.max)
        : spec.enum
          ? z.enum(spec.enum as [string, ...string[]])
          : z.string().max(spec.maxLength);
    shape[name] = spec.optional ? base.optional() : base;
  }
  return z.strictObject(shape).parse(input ?? {});
}

/** What a tool's program sees: enough to run, none of the bot's secrets. */
export function toolEnv(
  context: GuestToolContext,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    GUEST_THREAD_ID: context.threadId,
    GUEST_USER_ID: context.userId,
    GUEST_MESSAGE_ID: context.messageId,
  };
  for (const name of ["PATH", "HOME", "LANG", "TZ"]) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return env;
}

/** Run one configured tool. Never throws; failures come back as text for the model. */
export async function runGuestTool(
  tool: GuestTool,
  input: unknown,
  context: GuestToolContext,
): Promise<GuestToolResult> {
  let payload: string;
  try {
    payload = JSON.stringify(parseToolInput(tool, input));
  } catch (err) {
    const detail = err instanceof z.ZodError ? z.prettifyError(err) : String(err);
    return { ok: false, text: `Invalid input: ${detail}`.slice(0, ERROR_CHARS) };
  }
  const [program, ...args] = tool.command as [string, ...string[]];
  return new Promise((resolve) => {
    const child = execFile(
      program,
      args,
      { env: toolEnv(context), timeout: GUEST_TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || stdout.trim() || "the tool failed";
          resolve({ ok: false, text: detail.slice(0, ERROR_CHARS) });
        } else {
          resolve({ ok: true, text: stdout.trim().slice(0, OUTPUT_CHARS) || "done" });
        }
      },
    );
    // A program that never reads stdin closes the pipe; that is not a failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(payload);
  });
}
