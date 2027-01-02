// ---------------------------------------------------------------------------
// What the bot needs from the agent behind a conversation
//
// A provider runs an agent that has its own tools, its own loop and its own
// record of the conversation: Claude's CLI, for example. The bot keeps what is
// Discord's: channels, prompts, tools of its own, footers. Everything a session
// does with its agent goes through these types, so nothing outside a provider's
// folder needs to know which agent it is.
//
// A model that an agent can use through another address (a proxy, a local server)
// is not a provider. It is that agent with a different setting.
//
// To add one: implement AgentProvider in its own folder, list it in registry.ts,
// and add it to tests/integration/providers.test.ts, which every provider passes.
// ---------------------------------------------------------------------------

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { TaskEvent } from "../sdk/subagent-board.js";
import type { SessionTuning, TuningKind } from "../sdk/tuning.js";
import type { ModelServer } from "../shared/local-model.js";
import type { ServerProtocol } from "../shared/model-servers.js";
import type { CompactAt } from "./compact-at.js";

export type ProviderId = "claude" | "codex";

export interface AgentProvider {
  readonly id: ProviderId;
  /** For people: "Claude". */
  readonly label: string;
  /** What its conversations go through on their way, for people: "proxy". Undefined: nothing of the operator's. */
  via?(): string | undefined;
  /** Put on messages it answers. Without one, the model's family decides. */
  readonly mark?: string;
  /**
   * What its model ids start with in this bot, which is how a model names its
   * provider. Claude's have nothing, because people already use them that way.
   */
  readonly modelPrefix: string;
  /** The model servers it can run on (`StartOptions.local`): those that speak this. */
  readonly serverProtocol: ServerProtocol;
  /** Why it cannot run on any of them now, in words for the channel. That takes no sign-in. Absent: it always can. */
  serverProblem?(): string | undefined;

  /** How it is signed in. Asked for every message, so it must be cheap. */
  auth(): ProviderAuth;
  /** For the boot log. May start the agent's program to ask its version, so call it once. */
  status(): ProviderStatus;
  /** False when it cannot run at all: not installed, or nobody signed in. */
  isReady(): boolean;
  /** The command that sets it up. Absent when there is none, as with a provider that is always ready. */
  readonly setupCommand?: string;

  /** Models that can be named without asking anyone, the default first. */
  builtinModels(): string[];
  /** What the account offers. Undefined when there is no way to ask. Throws when asking fails. */
  listModels(): Promise<ProviderModel[] | undefined>;

  /**
   * What applies while `/cache` or `/effort` is not set, for a chat or for work a
   * schedule started. Undefined when it has no such setting.
   */
  tuningDefault(kind: TuningKind, scheduled?: boolean): TuningDefault | undefined;

  /** False when it does not say what its work costs. */
  readonly reportsCost: boolean;
  readonly compaction: Compaction;

  /** Whether it can hold an agent to `StartOptions.walls`. One that cannot must never be given any. */
  readonly keepsWalls: boolean;
  /** Why it cannot build a walled shell on this machine, as far as that shows before one is used. */
  shellProblem?(): string | undefined;
  /** Start or resume a conversation. */
  start(options: StartOptions): AgentSession;
  /**
   * Copy a conversation and return the copy's id. The original is only read, even while
   * it runs. `server`: the model server it is on.
   */
  fork(sessionId: string, cwd: string, server?: ModelServer): Promise<string>;
  /** One small question outside any conversation, answered in a fixed shape. Throws without an answer. */
  ask(question: Question): Promise<unknown>;
}

/**
 * "api"   a key, or a proxy with its own token
 * "cloud" an account at a cloud provider
 * "plan"  one person's subscription. Not for Claude: Anthropic does not let tools
 *         like this one offer it
 * "none"  nothing was set up for the bot
 */
export type ProviderAuth = "api" | "cloud" | "plan" | "none";

/**
 * Is this one person's own sign-in, which may not serve other people? With
 * nothing set up, all that can work is a login someone left on the machine, and
 * that is personal too. It says who may use the bot, not what a turn costs.
 */
export function isPersonal(auth: ProviderAuth): boolean {
  return auth === "plan" || auth === "none";
}

/** In words, never with a credential. */
export interface ProviderStatus {
  summary: string;
  warnings: string[];
  /** What it needs before it can answer. No problem while another provider is set up. */
  missing?: string;
}

export interface TuningDefault {
  /** Undefined: it depends on the model. */
  value?: string;
  /** Where the value comes from, when that is worth saying. */
  source?: string;
}

export interface ProviderModel {
  id: string;
  /** "chat", "image_generation", "embedding". Often not reported. */
  mode?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

/** How many tokens a model takes, as far as its agent knows. */
export interface ModelRoom {
  window?: number;
  /** Only where the agent is told, which is on a model server. */
  maxOutput?: number;
  /** A lower limit leaves too little room. Absent: the usual one of the agent. */
  least?: number;
}

/** What a conversation is on: a model server, or a model that takes `window` tokens. And when it is summarised there. */
export interface RunsOn {
  server?: ModelServer;
  window?: number;
  compactAt?: CompactAt;
}

/** When an agent summarises a conversation to make room. Each one counts in its own way. */
export interface Compaction {
  /**
   * At how many tokens, for a model with this room. A share that leaves too little room to
   * work, or none for a reply, becomes the nearest one that does. Undefined when only the
   * agent knows.
   */
  limit(room: ModelRoom, at: CompactAt): number | undefined;
  /** What counts for a model of the provider that takes `window` tokens, or nobody knows how many. */
  cloudRoom(window: number | undefined, at: CompactAt): ModelRoom;
  /** What the model of a server takes, counted as this agent does. Its entry says what the model holds. */
  serverRoom(server: Pick<ModelServer, "contextTokens" | "maxOutputTokens" | "lean">): ModelRoom;
  /** What a conversation typically still fills right after a summary. Undefined: never measured. */
  leftAfter(server?: Pick<ModelServer, "lean">): number | undefined;
  /** What to change when that leaves too little room to work. In sentences, with the setting's name. */
  advice(on: RunsOn): string;
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export interface AgentMessage {
  /** A UUID, by which the agent's side says what became of the message. */
  id: string;
  text: string;
}

/** What an agent with a profile can do. Everything it does not say is not there. */
export interface Walls {
  /** `none`: it runs nothing, and reads only the files in its folder. `walled`: its programs see that folder too, and `hosts`. */
  shell: "none" | "walled";
  hosts: readonly string[];
  /** Folders it can read besides its own. */
  readable: readonly string[];
}

export interface StartOptions {
  /**
   * What the user says. Stays open for the whole session: a message that comes
   * while the agent works joins the running turn.
   */
  messages: AsyncIterable<AgentMessage>;
  cwd: string;
  /**
   * The folder all sessions are in. Notes for the agent (CLAUDE.md and the like)
   * count from here down to `cwd`. Those above it are for people changing the bot,
   * or private to the person hosting it, and must not reach the agent.
   */
  workspace: string;
  /**
   * The folder of another channel, where this conversation was copied from. Notes from
   * it are not for this one, unless they are in `cwd`, and the copy can still have them.
   * Only Claude can leave them out; for others, the instructions have to do.
   */
  leftChannel?: string;
  /** Folders above `cwd` whose own notes are for others too, and so not for this conversation. */
  foreignNotes?: readonly string[];
  /** Variables for the agent, and so for the programs it runs, besides those of the bot. */
  env?: Readonly<Record<string, string>>;
  /**
   * Keys for its programs, by the names of their variables. Undefined takes one out that the
   * bot has. Apart from `env`, because these must not be written down anywhere: on a command
   * line, in a settings file, in the record of the conversation.
   */
  keys?: Readonly<Record<string, string | undefined>>;
  abort: AbortController;
  model: string;
  /**
   * How many tokens each model takes, by id, as far as the bot knows. All of them,
   * because `switchModel()` can go to any. An agent can think otherwise by itself.
   */
  modelWindows?: Readonly<Record<string, number>>;
  /** Used while `model` is overloaded, where the provider supports that. */
  fallbackModel?: string;
  /**
   * Continue this conversation. A ConversationGoneError means it no longer exists,
   * and is never thrown for a failure that could pass.
   */
  resume?: string;
  /** Who the agent is here and how to behave, on top of the provider's own instructions. */
  instructions: string;
  /**
   * With `resume`: the conversation has not been given these instructions yet. It
   * got others, or it is a copy of another one. They must reach the agent.
   */
  newInstructions?: boolean;
  /**
   * Started by a schedule, with nobody there to go on with it. What pays off only
   * when a conversation continues is not worth its price.
   */
  scheduled?: boolean;
  tools: Record<string, ToolServer>;
  /** `/cache`, `/effort` and when to summarise. What is not set is up to the provider. */
  tuning: SessionTuning;
  /** Only these tools and this folder, and `instructions` instead of the provider's own. For a provider that `keepsWalls`. */
  walls?: Walls;
  /**
   * Only to see whether an answer comes, see sdk/try-model.ts: the same connection, model and
   * tuning as ever, but no tools of ours, no notes or settings from folders, and no record.
   */
  isTrial?: boolean;
  /** Run on this model server instead of the provider's own. `lean`: only the basics, for a small context window. */
  local?: ModelServer;
}

export interface AgentSession extends AsyncIterable<AgentEvent> {
  /**
   * Stop the running turn and keep the conversation. Settles when that turn has
   * ended, so what comes next belongs to the next one. Ending this way is not an
   * error. Returns the ids of messages that will run anyway.
   */
  interrupt(): Promise<{ stillQueued: string[] }>;
  stopSubagent(id: string): Promise<void>;
  /** Use these from now on. What is not set goes back to the provider's default. */
  retune(tuning: SessionTuning): Promise<void>;
  /** The next program it runs has these, also within a turn. Absent: an agent gets its keys when it starts, and only then. */
  giveKeys?(keys: Readonly<Record<string, string>>): Promise<void>;
  /**
   * Go on with another model of this provider, on the same conversation: at once
   * where the agent can do that, else from the next turn. It says `ready` again with
   * the new model before anything comes from that one. Throws when the agent refuses
   * the model, and then stays with the one it has.
   */
  switchModel(model: string): Promise<void>;
}

/** An MCP server for the agent. */
export type ToolServer =
  /** One that lives in this process. A function, because an agent may connect more than once. */
  | { type: "in-process"; create: () => McpSdkServerConfigWithInstance }
  | { type?: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers: Record<string, string> };

export class ConversationGoneError extends Error {}

// ---------------------------------------------------------------------------
// What an agent reports
// ---------------------------------------------------------------------------

export type AgentEvent =
  /**
   * The agent is up. Nothing else comes before this. May repeat, with another model after
   * `switchModel()`. From the second one on it means that a turn is running, so a
   * `turn-end` has to follow.
   */
  | {
      type: "ready";
      sessionId?: string;
      model: string | null;
      /** `newInstructions` did not arrive, so they are due again at the next start. */
      missedInstructions?: boolean;
    }
  /** The main agent's next words and tool calls are from this model. */
  | { type: "model"; model: string }
  | {
      type: "text";
      text: string;
      /** Not said by the model: the agent writes its own errors this way as well. */
      isError?: boolean;
    }
  /** Tools go by Claude's names (`Bash`, `Read`, `Edit`, `mcp__server__tool`). */
  | { type: "tool"; id?: string; name: string; input?: Record<string, unknown> }
  | { type: "tool-failed"; id?: string; detail: string }
  | { type: "subagent"; event: TaskEvent }
  | { type: "plan-usage"; usage: PlanUsage }
  /** The agent's key was refused, and it goes on trying by itself. `problem` is for the channel, in words. */
  | { type: "key-refused"; problem: string }
  /** A request failed, and the agent tries it again by itself. Nothing to show: most of these pass. */
  /** `isUnreachable`: there was no connection, so nobody has refused anything. */
  | { type: "retrying"; problem: string; isUnreachable?: true }
  /**
   * The agent summarised the conversation to make room, at `before` tokens. `after`:
   * what it still fills, everything the model is sent included.
   */
  | { type: "compacted"; before?: number; after?: number }
  /** `error` is for the channel, in words. */
  | { type: "turn-end"; error?: string; usage?: TurnUsage }
  /**
   * The agent has seen these messages, and works on them until the next `turn-end`.
   * One that came too late for the running turn is seen in the next.
   */
  | { type: "taken"; messages: string[] }
  /**
   * The turn that took these messages in is over, however it ended. Comes after its
   * `turn-end`. A message can be answered without having been `taken` first.
   */
  | { type: "answered"; messages: string[] }
  /** Still working, with nothing to show. */
  | { type: "activity" };

export interface PlanUsage {
  /** Used share per limit, in percent: `{ label: "5h", percent: 42 }`. */
  windows: { label: string; percent: number }[];
  /** Past the plan's limits, spending paid credits. */
  extra: boolean;
}

/** One turn of the main agent. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  durationMs: number;
  /** For the whole conversation so far. Absent when the provider does not price its work. */
  totalCostUsd?: number;
  /** Tokens the conversation fills now, everything the model is sent included. Absent when not reported. */
  contextTokens?: number;
  /** How many tokens the agent takes its model to hold. Absent when not reported. */
  window?: number;
  /** The model that wrote most, when known. */
  model?: string;
}

// ---------------------------------------------------------------------------
// Small questions
// ---------------------------------------------------------------------------

export interface Question {
  /** A small model is enough. A provider without a choice uses its own. */
  model?: string;
  system: string;
  prompt: string;
  /** What the answer is and its JSON Schema, an object. The caller still validates it. */
  answer: { name: string; description: string; schema: { type: "object"; [key: string]: unknown } };
  timeoutMs: number;
  /** For a provider that calls its API itself. */
  maxTokens: number;
  maxRetries: number;
}
