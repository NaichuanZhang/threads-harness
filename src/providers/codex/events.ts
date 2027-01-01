// Codex's notifications, in the terms every provider reports in (types.ts).

import type { TaskEvent } from "../../sdk/subagent-board.js";
import type { AgentEvent, PlanUsage } from "../types.js";
import type { Notification } from "./app-server.js";

type Fields = Record<string, unknown>;
type AgentOutcome = Extract<TaskEvent, { kind: "notification" }>["status"];

const COMMAND_CHARS = 80;
const TASK_CHARS = 120;
const DETAIL_CHARS = 200;
const HOUR_MINS = 60;
const WEEK_MINS = 7 * 24 * HOUR_MINS;
const SIGN_IN_HINT = "Sign in again with `npm run codex:setup -- --login` on the bot's machine.";

const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const records = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** `/bin/zsh -lc 'npm test'` → `npm test`. */
export function plainCommand(command: string): string {
  const inner = /^\S*\/(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/.exec(command)?.[1] ?? command;
  const quoted = /^(['"])([\s\S]*)\1$/.exec(inner.trim());
  return quoted ? quoted[2] : inner.trim();
}

type Tool = { name: string; input: Fields };

function describeCommand(item: Fields): Tool {
  const actions = records(item.commandActions);
  const [action] = actions;
  if (actions.length === 1 && action.type === "read") return { name: "Read", input: { file_path: text(action.path) } };
  if (actions.length === 1 && (action.type === "search" || action.type === "listFiles")) {
    return { name: "Grep", input: { pattern: text(action.query) || text(action.path) } };
  }
  const command = plainCommand(text(item.command));
  const [line] = command.replaceAll("`", "'").split("\n");
  const short = line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;
  return { name: "Bash", input: { command, description: `Running \`${short}\`` } };
}

/** Codex can change several files at once, and move them. */
function describeChanges(item: Fields): Fields {
  const paths = records(item.changes)
    .flatMap(({ path, kind }) => [text(path), isRecord(kind) ? text(kind.move_path) : ""])
    .filter(Boolean);
  return { file_path: paths[0] ?? "", ...(paths.length > 1 ? { file_paths: paths } : {}) };
}

/** The tool an item stands for. Undefined for items that are not tools. */
export function describeItem(item: Fields): Tool | undefined {
  switch (item.type) {
    case "commandExecution":
      return describeCommand(item);
    case "fileChange":
      return { name: "Edit", input: describeChanges(item) };
    case "mcpToolCall":
      return { name: `mcp__${text(item.server)}__${text(item.tool)}`, input: isRecord(item.arguments) ? item.arguments : {} };
    case "webSearch":
      return { name: "WebSearch", input: { query: text(item.query) } };
    case "imageView":
      return { name: "Read", input: { file_path: text(item.path) } };
    default:
      return undefined;
  }
}

/** Why a tool failed. Undefined when it did not. */
function failureOf(item: Fields): string | undefined {
  if (item.status !== "failed" && item.status !== "declined") return undefined;
  const said = isRecord(item.result) ? records(item.result.content).map((part) => text(part.text)).join(" ") : "";
  const reason =
    (isRecord(item.error) && text(item.error.message)) ||
    said ||
    text(item.aggregatedOutput) ||
    (typeof item.exitCode === "number" ? `exit code ${item.exitCode}` : "");
  return reason.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS);
}

/** Limits come by their length: `{ usedPercent, windowDurationMins }`. */
export function codexPlanUsage(limits: unknown): PlanUsage | undefined {
  if (!isRecord(limits)) return undefined;
  const windows = [limits.primary, limits.secondary].filter(isRecord).map((window) => {
    const mins = count(window.windowDurationMins);
    const label = mins === WEEK_MINS ? "week" : mins >= HOUR_MINS ? `${Math.round(mins / HOUR_MINS)}h` : "limit";
    return { label, percent: Math.round(count(window.usedPercent)) };
  });
  return { windows, extra: false };
}

const AGENT_OUTCOME: Record<string, AgentOutcome> = {
  completed: "completed",
  errored: "failed",
  notFound: "failed",
  interrupted: "stopped",
  shutdown: "stopped",
};

const NO_USAGE = { input: 0, cached: 0, output: 0 };

/** Follows one conversation: its running turn, what it used, and its subagents. */
/** For whoever waits for an answer and gives up before Codex does. Without a connection it waits for the network, for minutes. */
function retrying({ message, additionalDetails, codexErrorInfo }: Fields): AgentEvent {
  const problem = text(additionalDetails) || text(message) || "no reason given";
  const [kind, detail] = isRecord(codexErrorInfo) ? (Object.entries(codexErrorInfo)[0] ?? []) : [];
  const hasStatus = isRecord(detail) && Boolean(detail.httpStatusCode);
  const isUnreachable = !hasStatus && (/ConnectionFailed$/.test(kind ?? "") || problem.startsWith("Connection failed"));
  return { type: "retrying", problem, ...(isUnreachable ? { isUnreachable } : {}) };
}

export class CodexEvents {
  /** The turn in flight, if any. */
  activeTurn: string | undefined;
  /** The last turn Codex announced, running or over. */
  latestTurn: string | undefined;
  /** Tokens in the conversation and the room for them, from the latest report. */
  context: { used: number; window: number } | undefined;

  /** How full the conversation was when Codex began to summarise it. It reports the new size before it is done. */
  private summarisedAt: number | undefined;
  private usage = NO_USAGE;
  private totalTokens: number | undefined;
  /** Subagents still running: their thread id, and their turn once it is known. */
  private readonly agents = new Map<string, string | undefined>();
  /** Every subagent announced so far, since Codex can mention one more than once. */
  private readonly announced = new Set<string>();

  constructor(
    private readonly threadId: string,
    /** Without one, as on a model server, signing in again does not help, and limits are not the plan's. */
    private readonly connection: { hasSignIn: boolean } = { hasSignIn: true },
  ) {}

  /** The running turn of one subagent, to stop it. */
  agentTurn(agentThreadId: string): string | undefined {
    return this.agents.get(agentThreadId);
  }

  translate(notification: Notification): AgentEvent[] {
    const events = this.read(notification);
    return events.length > 0 ? events : [{ type: "activity" }];
  }

  private read({ method, params }: Notification): AgentEvent[] {
    if (method === "account/rateLimits/updated") {
      const usage = this.connection.hasSignIn ? codexPlanUsage(params.rateLimits) : undefined;
      return usage ? [{ type: "plan-usage", usage }] : [];
    }
    const item = isRecord(params.item) ? params.item : undefined;
    if (params.threadId !== this.threadId) return this.fromAgent(method, params, item);
    switch (method) {
      case "turn/started":
        this.activeTurn = isRecord(params.turn) ? text(params.turn.id) : undefined;
        this.latestTurn = this.activeTurn;
        this.usage = NO_USAGE;
        return [];
      case "thread/tokenUsage/updated":
        this.countTokens(params.tokenUsage);
        return [];
      case "item/started":
        return item ? this.started(item) : [];
      case "item/completed":
        return item ? this.completed(item) : [];
      case "turn/completed":
        return isRecord(params.turn) ? [this.ended(params.turn)] : [];
      case "error":
        return params.willRetry === true && isRecord(params.error) ? [retrying(params.error)] : [];
      default:
        return [];
    }
  }

  private completed(item: Fields): AgentEvent[] {
    if (item.type === "agentMessage") return [{ type: "text", text: text(item.text) }];
    if (item.type === "contextCompaction") return [this.summarised()];
    if (item.type === "subAgentActivity") return this.agentActivity(item);
    if (item.type === "collabAgentToolCall") return this.agentCall(item);
    return this.toolEnded(item);
  }

  private summarised(): AgentEvent {
    const before = this.summarisedAt;
    const after = this.context?.used;
    return { type: "compacted", before, ...(after === before ? {} : { after }) };
  }

  private started(item: Fields): AgentEvent[] {
    if (item.type === "contextCompaction") this.summarisedAt = this.context?.used;
    return this.toolStarted(item);
  }

  private toolStarted(item: Fields): AgentEvent[] {
    const tool = describeItem(item);
    return tool ? [{ type: "tool", id: text(item.id), ...tool }] : [];
  }

  private toolEnded(item: Fields): AgentEvent[] {
    const detail = describeItem(item) && failureOf(item);
    return detail === undefined ? [] : [{ type: "tool-failed", id: text(item.id), detail }];
  }

  private countTokens(reported: unknown): void {
    if (!isRecord(reported) || !isRecord(reported.last) || !isRecord(reported.total)) return;
    const { last, total } = reported;
    this.context = { used: count(last.totalTokens), window: count(reported.modelContextWindow) };
    const repeated = total.totalTokens === this.totalTokens;
    this.totalTokens = count(total.totalTokens);
    // Outside a turn it is the history of a resumed conversation.
    if (repeated || !this.activeTurn) return;
    this.usage = {
      input: this.usage.input + count(last.inputTokens),
      cached: this.usage.cached + count(last.cachedInputTokens),
      output: this.usage.output + count(last.outputTokens),
    };
  }

  private ended(turn: Fields): AgentEvent {
    this.activeTurn = undefined;
    this.latestTurn = text(turn.id);
    const { input, cached, output } = this.usage;
    return {
      type: "turn-end",
      error: turn.status === "failed" ? this.explain(turn.error) : undefined,
      usage: {
        // Codex counts cached tokens as part of the input.
        inputTokens: Math.max(0, input - cached),
        outputTokens: output,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        durationMs: count(turn.durationMs),
        ...(this.context ? { contextTokens: this.context.used, window: this.context.window || undefined } : {}),
      },
    };
  }

  private explain(error: unknown): string {
    if (!isRecord(error)) return "Codex gave no reason";
    const reason = text(error.message) || "Codex gave no reason";
    return error.codexErrorInfo === "unauthorized" && this.connection.hasSignIn ? `${reason} ${SIGN_IN_HINT}` : reason;
  }

  // Subagents: each one is a Codex thread of its own, and can start more.

  /** GPT-6 reports subagents as activity, with a path such as `/root/check_tests`. */
  private agentActivity(item: Fields): AgentEvent[] {
    const id = text(item.agentThreadId);
    const path = text(item.agentPath).split("/").filter(Boolean);
    if (item.kind === "started") {
      return this.agentStarted(id, { description: path.at(-1)?.replaceAll("_", " "), spawnDepth: path.length - 1 });
    }
    const status = AGENT_OUTCOME[text(item.kind)];
    return status ? this.agentDone(id, status) : [];
  }

  /** Earlier models call a tool for it, with the task as the prompt. */
  private agentCall(item: Fields): AgentEvent[] {
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(text) : [];
    const prompt = text(item.prompt).trim();
    const started =
      item.tool === "spawnAgent" && item.status === "completed"
        ? receivers.flatMap((id) => this.agentStarted(id, { description: prompt.split("\n")[0], prompt, toolUseId: text(item.id) }))
        : [];
    const done = Object.entries(isRecord(item.agentsStates) ? item.agentsStates : {}).flatMap(([id, state]) => {
      const status = isRecord(state) ? AGENT_OUTCOME[text(state.status)] : undefined;
      return status && isRecord(state) ? this.agentDone(id, status, text(state.message)) : [];
    });
    return [...started, ...done];
  }

  private fromAgent(method: string, params: Fields, item: Fields | undefined): AgentEvent[] {
    const id = text(params.threadId);
    if (!this.announced.has(id)) return [];
    if (method === "item/completed" && item?.type === "subAgentActivity") return this.agentActivity(item);
    // Of its tools only the edits: which files a thread changes counts, whoever does it.
    if (item?.type === "fileChange") return method === "item/started" ? this.toolStarted(item) : this.toolEnded(item);
    if (!this.agents.has(id) || !isRecord(params.turn)) return [];
    if (method === "turn/started") this.agents.set(id, text(params.turn.id));
    if (method !== "turn/completed") return [];
    return this.agentDone(id, AGENT_OUTCOME[text(params.turn.status)] ?? "failed");
  }

  private agentStarted(
    id: string,
    { description, ...about }: { description?: string; prompt?: string; spawnDepth?: number; toolUseId?: string },
  ): AgentEvent[] {
    if (!id || this.announced.has(id)) return [];
    this.announced.add(id);
    this.agents.set(id, undefined);
    const task = description?.slice(0, TASK_CHARS) || "subagent";
    return [{ type: "subagent", event: { kind: "started", taskId: id, description: task, subagentType: "codex", ...about } }];
  }

  private agentDone(id: string, status: AgentOutcome, summary = ""): AgentEvent[] {
    if (!this.agents.delete(id)) return [];
    return [{ type: "subagent", event: { kind: "notification", taskId: id, status, summary: summary || undefined } }];
  }
}
