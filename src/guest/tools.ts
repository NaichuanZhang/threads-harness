// The tools of a guest thread: exactly the commands the operator lists in data/config.json.

import type Anthropic from "@anthropic-ai/sdk";
import type { CommandTool } from "../shared/command-spec.js";
import { runCommandTool, type ToolLimits, type ToolResult } from "../shared/command-tool.js";

const LIMITS: ToolLimits = { timeoutMs: 30_000, outputChars: 2000 };

/** Facts about the request, from Discord rather than from the model. */
export interface GuestToolContext {
  threadId: string;
  userId: string;
  messageId: string;
}

export function toolDefinition(tool: CommandTool): Anthropic.Tool {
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

/** Run one configured tool. Never throws; failures come back as text for the model. */
export const runGuestTool = (tool: CommandTool, input: unknown, { threadId, userId, messageId }: GuestToolContext): Promise<ToolResult> =>
  runCommandTool(tool, input, { GUEST_THREAD_ID: threadId, GUEST_USER_ID: userId, GUEST_MESSAGE_ID: messageId }, LIMITS);
