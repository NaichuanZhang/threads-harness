// The Claude SDK's messages, in the terms every provider reports in (types.ts).

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TaskEvent } from "../../sdk/subagent-board.js";
import type { ModelServer } from "../../shared/local-model.js";
import { LOCAL_SERVER } from "../../shared/model-servers.js";
import type { AgentEvent, RunsOn, TurnUsage } from "../types.js";
import { signInProblem } from "./auth.js";
import { isThrashing, thrashingText } from "./compaction.js";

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

/** What to change when a model server refuses how it was asked to think. The local one has no entry to change. */
function thinkingAdvice(text: string, { name, thinkingTokens }: ModelServer): string | undefined {
  if (!/\b400\b/.test(text) || name === LOCAL_SERVER) return undefined;
  const [server, ...model] = name.split("/");
  const where = `${model.length > 0 ? `this model, under \`models\` of \`${server}\`` : `\`${server}\``} in data/config.json`;
  if (thinkingTokens && /thinking|budget_tokens/i.test(text)) return `Set \`thinkingTokens\` to 0 for ${where}, then write again.`;
  return /effort/i.test(text) ? `List the levels it takes as \`efforts\` of ${where}, or \`[]\` to send none. Then write again.` : undefined;
}

/** The CLI's own words for an error, with what the bot needs in place of its advice. */
function errorText(text: string, on: RunsOn): string {
  if (isThrashing(text)) return thrashingText(on);
  const advice = on.server && thinkingAdvice(text, on.server);
  if (advice) return `${text} · ${advice}`;
  const parts = text.split(/(?<= · |\. )/);
  const others = parts.filter((part) => !SIGN_IN_ADVICE.test(part));
  if (others.length === parts.length) return text;
  const problem = others.join("").replace(/[ ·.]+$/, "");
  // It says this of a refused token as well.
  return problem && problem !== "Not logged in" ? `${problem} · ${signInProblem()}` : signInProblem();
}

function fromAssistant(message: SDKMessage, on: RunsOn): AgentEvent[] {
  // Set when the CLI writes an error as if the model had said it.
  const failed = str((message as { error?: unknown }).error) !== undefined;
  const parent = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  const model = str((message as { message?: { model?: unknown } }).message?.model);
  const said = contentOf(message).flatMap((block): AgentEvent[] => {
    if (block.type === "text") {
      if (typeof block.text !== "string") return [];
      return [failed ? { type: "text", text: errorText(block.text, on), isError: true } : { type: "text", text: block.text }];
    }
    if (block.type !== "tool_use") return [];
    const id = str(block.id);
    const name = str(block.name) ?? "tool";
    // A subagent blocked on ask_user, ask_form or request_key is the one reliable "needs you" signal.
    const waiting = typeof parent === "string" && id && /(^|__)(ask_user|ask_form|request_key)$/.test(name);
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

/** How large the CLI takes a model to be, which is what it goes by. */
export function windowOf(message: SDKMessage, model: string | undefined): number | undefined {
  const { modelUsage } = message as { modelUsage?: Record<string, Fields | undefined> };
  return (model && n(modelUsage?.[model]?.contextWindow)) || undefined;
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

function resultError(result: Fields, on: RunsOn): string {
  if (result.terminal_reason === "rapid_refill_breaker") return thrashingText(on);
  return errorText(str(result.result) ?? str(result.subtype) ?? "unknown error", on);
}

/** The conversation's size when the CLI summarised it. Undefined for every other message. */
export function summarisedAt(message: SDKMessage): { before?: number } | undefined {
  if (message.type !== "system" || message.subtype !== "compact_boundary") return undefined;
  return { before: n((message.compact_metadata as Fields | undefined)?.pre_tokens) };
}

/** Why the CLI could not summarise. It goes on, and tries again. */
export function summaryFailure(message: SDKMessage): string | undefined {
  const { type, subtype, compact_result, compact_error } = message as Fields;
  if (type !== "system" || subtype !== "status" || compact_result !== "failed") return undefined;
  return str(compact_error) ?? "no reason given";
}

/**
 * The CLI tries a refused key ten more times, for about three minutes, and only then
 * reports an error. Undefined for the later tries, and for problems that can pass.
 */
function refusedKey(message: SDKMessage, { server }: RunsOn): AgentEvent | undefined {
  const { subtype, attempt, error } = message as Fields;
  if (subtype !== "api_retry" || attempt !== 1 || error !== "authentication_failed") return retrying(message);
  const problem = server
    ? `Model server \`${server.name}\` refused the key. Check its \`apiKey\` in data/config.json and .env.`
    : signInProblem();
  return { type: "key-refused", problem };
}

/** For whoever waits for an answer and gives up before the CLI does. Without a status there was no connection, and the CLI calls that "unknown". */
function retrying(message: SDKMessage): AgentEvent | undefined {
  const { subtype, error, error_status: status } = message as Fields;
  if (subtype !== "api_retry") return undefined;
  if (!status) return { type: "retrying", problem: "no connection", isUnreachable: true };
  return { type: "retrying", problem: [status, str(error)?.replaceAll("_", " ")].filter(Boolean).join(" ") };
}

function translate(message: SDKMessage, on: RunsOn): AgentEvent[] {
  switch (message.type) {
    case "system": {
      if ((message as { subtype?: string }).subtype === "init") {
        const { session_id, model } = message as Fields;
        return [{ type: "ready", sessionId: str(session_id), model: str(model) ?? null }];
      }
      const refused = refusedKey(message, on);
      if (refused) return [refused];
      const event = taskEventFromSdk(message);
      return event ? [{ type: "subagent", event }] : [];
    }
    case "assistant":
      return fromAssistant(message, on);
    case "user":
      return fromToolResults(message);
    case "result": {
      const result = message as Fields;
      return [{ type: "turn-end", error: result.is_error ? resultError(result, on) : undefined, usage: usageOf(result) }];
    }
    default:
      return [];
  }
}

/** `on`: what the conversation is on, because an error may have to name the setting to change. */
export function claudeEvents(message: SDKMessage, on: RunsOn = {}): AgentEvent[] {
  const events = translate(message, on);
  return events.length > 0 ? events : [{ type: "activity" }];
}
