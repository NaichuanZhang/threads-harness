// The Claude SDK's messages, in the terms every provider reports in (types.ts).

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TaskEvent } from "../../sdk/subagent-board.js";
import type { AgentEvent, TurnUsage } from "../types.js";
import { signInProblem } from "./auth.js";

type Fields = Record<string, unknown>;

/** Max characters of a failed tool result for the channel. */
const TOOL_ERROR_CHARS = 200;

/** Task types that are subagents. local_bash (background shells) is not. */
const SUBAGENT_TASK_TYPES = new Set(["local_agent", "remote_agent", "local_workflow"]);

/** Coerce an unknown JSON number to a finite number, defaulting to 0. */
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * The model that did most of the talking in a turn, from the SDK's per-model
 * usage map. Subagents can add entries, so pick the busiest rather than the
 * first.
 */
function primaryModel(modelUsage: unknown): string | null {
  if (!modelUsage || typeof modelUsage !== "object") return null;
  let best: string | null = null;
  let bestTokens = -1;
  for (const [model, usage] of Object.entries(modelUsage as Record<string, unknown>)) {
    const tokens = num((usage as Record<string, unknown> | null)?.outputTokens);
    if (tokens > bestTokens) {
      bestTokens = tokens;
      best = model;
    }
  }
  return best;
}

/** One-line summary of a failed tool_result's content, for the channel. */
function summariseToolResult(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        const p = part as Record<string, unknown>;
        return p && p.type === "text" && typeof p.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join(" ");
  }
  return text.replace(/\s+/g, " ").trim().slice(0, TOOL_ERROR_CHARS);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function n(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Turn an SDK `system` message into a board event, or null when it is not a
 * task message or is one the board should not show (ambient/housekeeping
 * tasks, background shells).
 */
export function taskEventFromSdk(message: unknown): TaskEvent | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.type !== "system") return null;
  const taskId = str(m.task_id);
  if (!taskId) return null;
  const usage = (m.usage ?? {}) as Record<string, unknown>;

  switch (m.subtype) {
    case "task_started": {
      if (m.skip_transcript === true) return null;
      const taskType = str(m.task_type);
      if (taskType && !SUBAGENT_TASK_TYPES.has(taskType) && !str(m.subagent_type)) return null;
      return {
        kind: "started",
        taskId,
        description: str(m.description) ?? str(m.workflow_name) ?? "subagent",
        subagentType: str(m.subagent_type),
        prompt: str(m.prompt),
        spawnDepth: n(m.spawn_depth),
        isBackgrounded: typeof m.is_backgrounded === "boolean" ? m.is_backgrounded : undefined,
        toolUseId: str(m.tool_use_id),
      };
    }
    case "task_progress":
      return {
        kind: "progress",
        taskId,
        description: str(m.description),
        totalTokens: n(usage.total_tokens),
        toolUses: n(usage.tool_uses),
        durationMs: n(usage.duration_ms),
        lastToolName: str(m.last_tool_name),
        summary: str(m.summary),
      };
    case "task_updated": {
      const patch = (m.patch ?? {}) as Record<string, unknown>;
      return {
        kind: "updated",
        taskId,
        status: str(patch.status),
        description: str(patch.description),
        error: str(patch.error),
        isBackgrounded: typeof patch.is_backgrounded === "boolean" ? patch.is_backgrounded : undefined,
      };
    }
    case "task_notification": {
      const status = m.status;
      if (status !== "completed" && status !== "failed" && status !== "stopped") return null;
      return {
        kind: "notification",
        taskId,
        status,
        summary: str(m.summary),
        totalTokens: n(usage.total_tokens),
        toolUses: n(usage.tool_uses),
        durationMs: n(usage.duration_ms),
      };
    }
    default:
      return null;
  }
}

const contentOf = (message: SDKMessage): Fields[] => {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  return Array.isArray(content) ? (content as Fields[]) : [];
};

/**
 * The CLI's advice to sign in as a person, which is no way to run a bot. A web
 * address that ends in /login is something else, and so is "your subscription" in
 * a proxy's own words.
 */
const SIGN_IN_ADVICE =
  /(?<!\S)\/login\b|claude auth login|setup-token|claude\.ai account|to use your subscription|\b(?:log|sign) in again\b/i;

/** The CLI's own words for an error, with what the bot needs in place of that advice. */
function errorText(text: string): string {
  const parts = text.split(/(?<= · |\. )/);
  const others = parts.filter((part) => !SIGN_IN_ADVICE.test(part));
  if (others.length === parts.length) return text;
  const problem = others.join("").replace(/[ ·.]+$/, "");
  // It says this of a refused token as well.
  return problem && problem !== "Not logged in" ? `${problem} · ${signInProblem()}` : signInProblem();
}

function fromAssistant(message: SDKMessage): AgentEvent[] {
  // Set when the CLI writes an error as if the model had said it.
  const failed = str((message as { error?: unknown }).error) !== undefined;
  const parent = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  const model = str((message as { message?: { model?: unknown } }).message?.model);
  const said = contentOf(message).flatMap((block): AgentEvent[] => {
    if (block.type === "text") {
      if (typeof block.text !== "string") return [];
      return [{ type: "text", text: failed ? errorText(block.text) : block.text }];
    }
    if (block.type !== "tool_use") return [];
    const id = str(block.id);
    const name = str(block.name) ?? "tool";
    // A subagent blocked on ask_user or ask_form is the one reliable "needs you" signal.
    const waiting = typeof parent === "string" && id && /(^|__)ask_(user|form)$/.test(name);
    return [
      ...(waiting ? [{ type: "subagent", event: { kind: "ask_started", parentToolUseId: parent, askToolUseId: id } } as const] : []),
      { type: "tool", id, name, input: block.input as Fields | undefined },
    ];
  });
  return parent == null && model ? [{ type: "model", model }, ...said] : said;
}

function fromToolResults(message: SDKMessage): AgentEvent[] {
  return contentOf(message).flatMap((block): AgentEvent[] => {
    if (block.type !== "tool_result") return [];
    const id = str(block.tool_use_id);
    return [
      ...(id ? [{ type: "subagent", event: { kind: "ask_answered", askToolUseId: id } } as const] : []),
      ...(block.is_error === true ? [{ type: "tool-failed", id, detail: summariseToolResult(block.content) } as const] : []),
    ];
  });
}

/**
 * What the conversation filled with one reply of the main agent: all the model was
 * sent for it, and what it answered. Undefined for every other message.
 */
export function contextTokens(message: SDKMessage): number | undefined {
  if (message.type !== "assistant" || message.parent_tool_use_id != null) return undefined;
  const usage = message.message?.usage as unknown as Fields | undefined;
  if (!usage) return undefined;
  const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } = usage;
  const total = num(input_tokens) + num(cache_read_input_tokens) + num(cache_creation_input_tokens) + num(output_tokens);
  // An error that the CLI words as a reply has none.
  return total || undefined;
}

/**
 * `usage` is per turn for the main loop, but `total_cost_usd` counts up over the
 * whole conversation, and so does `modelUsage`.
 */
function usageOf(result: Fields): TurnUsage | undefined {
  const usage = result.usage as Fields | undefined;
  if (!usage) return undefined;
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens: num(usage.cache_read_input_tokens),
    cacheWriteTokens: num(usage.cache_creation_input_tokens),
    durationMs: num(result.duration_ms),
    totalCostUsd: num(result.total_cost_usd),
    model: primaryModel(result.modelUsage) ?? undefined,
  };
}

function translate(message: SDKMessage): AgentEvent[] {
  switch (message.type) {
    case "system": {
      if ((message as { subtype?: string }).subtype === "init") {
        const { session_id, model } = message as Fields;
        return [{ type: "ready", sessionId: str(session_id), model: str(model) ?? null }];
      }
      const event = taskEventFromSdk(message);
      return event ? [{ type: "subagent", event }] : [];
    }
    case "assistant":
      return fromAssistant(message);
    case "user":
      return fromToolResults(message);
    case "result": {
      const result = message as Fields;
      const error = result.is_error ? errorText(str(result.result) ?? str(result.subtype) ?? "unknown error") : undefined;
      return [{ type: "turn-end", error, usage: usageOf(result) }];
    }
    default:
      return [];
  }
}

export function claudeEvents(message: SDKMessage): AgentEvent[] {
  const events = translate(message);
  return events.length > 0 ? events : [{ type: "activity" }];
}
