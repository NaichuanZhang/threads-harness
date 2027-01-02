// One conversation with Codex: one app-server, for as long as the session lasts.
//
// A message starts a turn when Codex is idle and joins the running one otherwise.

import { createLogger } from "../../logging/logger.js";
import { isInsideDir } from "../../sdk/session-dirs.js";
import type { ModelServer } from "../../shared/local-model.js";
import { ConversationGoneError, type AgentEvent, type AgentMessage, type AgentSession, type StartOptions, type ToolServer } from "../types.js";
import { startAppServer, withAppServer, type AppServer } from "./app-server.js";
import { codexAuth } from "./auth.js";
import { codexCompaction } from "./compaction.js";
import { usualEffort, usualModel } from "./effort.js";
import { CodexEvents, codexPlanUsage } from "./events.js";
import { gatewayParams } from "./gateway.js";
import { CODEX_PREFIX, codexModelId } from "./models.js";
import { serveTools, type ToolSocket } from "./tool-socket.js";

const log = createLogger("codex");

/** A tool can wait for a person (a question, a browser takeover). */
const TOOL_TIMEOUT_SEC = 1800;
/** A shared server's first start may have to download its package. */
const TOOL_START_SEC = 60;
/** How long an interrupted turn may take to end. */
const INTERRUPT_WAIT_MS = 10_000;
const GONE = /no rollout found|invalid session id/i;

/** Events in the order they came, for one reader. */
class Outbox {
  private readonly queue: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private over: { error?: Error } | undefined;

  push(...events: AgentEvent[]): void {
    this.queue.push(...events);
    this.wake?.();
  }

  end(error?: Error): void {
    this.over ??= { error };
    this.wake?.();
  }

  async *read(): AsyncGenerator<AgentEvent> {
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift()!;
      if (this.over?.error) throw this.over.error;
      if (this.over) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

/** An entry of Codex's `mcp_servers`. Undefined when Codex cannot use the server. */
async function mcpServer(name: string, server: ToolServer, sockets: ToolSocket[], place: StartOptions["env"]): Promise<Record<string, unknown> | undefined> {
  if (server.type === "in-process") {
    const socket = await serveTools(() => server.create().instance);
    sockets.push(socket);
    return {
      command: socket.command,
      args: socket.args,
      startup_timeout_sec: TOOL_START_SEC,
      tool_timeout_sec: TOOL_TIMEOUT_SEC,
      // Always in view, not behind Codex's tool search.
      omit_tools_from: ["deferred"],
    };
  }
  // Codex starts it with an environment of its own, without what the session is given.
  if ("command" in server) return { command: server.command, args: server.args, env: { ...place, ...server.env } };
  if (server.type === "http") return { url: server.url, http_headers: server.headers };
  console.warn(`[codex] MCP server "${name}" skipped: Codex does not support the sse type`);
  return undefined;
}

type Connection = Pick<StartOptions, "local">;

/** The name Codex goes by. The bot's names for a server's models are the server's own. */
const nativeId = ({ local }: Connection, id: string) => (local ? id : codexModelId(id));
const botId = ({ local }: Connection, model: string) => (local ? model : `${CODEX_PREFIX}${model}`);

async function threadParams(options: StartOptions, sockets: ToolSocket[]): Promise<Record<string, unknown>> {
  const servers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(options.tools)) {
    const entry = await mcpServer(name, server, sockets, options.env);
    if (entry) servers[name] = { ...entry, default_tools_approval_mode: "approve" };
  }
  const model = nativeId(options, options.model);
  const { local } = options;
  const gateway = local && gatewayParams(local);
  return {
    ...(model ? { model } : {}),
    ...(gateway ? { modelProvider: gateway.modelProvider } : {}),
    cwd: options.cwd,
    // Unguarded by operator choice, like every session.
    approvalPolicy: "never",
    sandbox: options.isTrial ? "read-only" : "danger-full-access",
    ...(options.isTrial ? { ephemeral: true, baseInstructions: options.instructions } : { developerInstructions: options.instructions }),
    config: {
      ...gateway?.config,
      ...(local ? { model_context_window: local.contextTokens } : {}),
      mcp_servers: servers,
      // The session's notes file, and the ones above it up to the workspace root
      // (the folder that has `sessions` in it), but not the bot's own source docs.
      // Elsewhere, in a channel's project, only that folder's own. The same when
      // some of those above are for others: Codex takes all of them or none.
      project_doc_fallback_filenames: ["CLAUDE.md"],
      // For all of them together. Its usual 32 KB would cut off the thread's own, which come last.
      project_doc_max_bytes: options.isTrial ? 0 : 256 * 1024,
      project_root_markers: isInsideDir(options.workspace, options.cwd) && !options.foreignNotes?.length ? ["sessions"] : [],
    },
  };
}

interface OpenedThread {
  thread: { id: string };
  model?: string;
  /** The one stored with the conversation, or from Codex's own settings. */
  reasoningEffort?: string | null;
}

async function openThread(codex: AppServer, params: object, resume: string | undefined): Promise<OpenedThread> {
  if (!resume) return codex.request<OpenedThread>("thread/start", params);
  try {
    return await codex.request<OpenedThread>("thread/resume", { ...params, threadId: resume, excludeTurns: true });
  } catch (err) {
    // Any other failure (signed out, being reinstalled) passes, and the
    // conversation is still there then.
    const reason = err instanceof Error ? err.message : String(err);
    throw GONE.test(reason) ? new ConversationGoneError(reason, { cause: err }) : err;
  }
}

/**
 * Codex keeps the instructions a conversation started with, also when a resume or
 * a fork passes others. So the new ones go into the conversation, behind what was
 * said, which also leaves everything before them in the cache. When Codex compacts
 * the conversation, it uses the ones from the resume itself.
 */
async function tellNewInstructions(codex: AppServer, threadId: string, instructions: string): Promise<void> {
  const text = `Your instructions have changed. These replace the earlier ones:\n\n${instructions}`;
  await codex.request("thread/inject_items", {
    threadId,
    items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }],
  });
}

/** Codex could not say how hard it usually thinks, so it goes on as before. */
const keepEffort = (err: unknown): undefined => {
  log.warn(`Kept the conversation's effort: ${String(err)}`);
  return undefined;
};

const atMost = (ms: number, work: Promise<void>) =>
  Promise.race([work, new Promise<void>((resolve) => void setTimeout(resolve, ms).unref())]);

/** What a turn of our own still reports: that it shrank the conversation, and what is not part of it. */
const SHOWN_WHILE_QUIET: ReadonlySet<AgentEvent["type"]> = new Set(["compacted", "subagent", "plan-usage"]);

export function startCodex(options: StartOptions): AgentSession {
  const { signal } = options.abort;
  const outbox = new Outbox();
  const sockets: ToolSocket[] = [];
  let server: AppServer | undefined;
  let events: CodexEvents | undefined;
  let threadId = "";
  /** True while a turn of our own, that the channel should not see, is running. */
  let quiet = false;
  /** Settles when the message being handed over belongs to a turn. */
  let handover: Promise<void> = Promise.resolve();
  let onTurnEnd: (() => void)[] = [];
  /** The messages in the running turn, by id. */
  let inTurn: string[] = [];
  let lastEnded = "";
  /** Goes up with every interrupt, so a message still waiting for its turn is dropped. */
  let interrupts = 0;
  let model = nativeId(options, options.model);
  /** The one to go on with, from the next turn. */
  let nextModel: string | undefined;
  let { tuning } = options;
  /** Goes with every turn. Undefined: up to Codex. */
  let effort: string | undefined = tuning.effort;

  /** Undefined on a model server, whose model may not take one. */
  const defaultEffort = async (codex: AppServer, of: string | undefined) =>
    options.local ? undefined : usualEffort(codex, options.cwd, of);

  const closeAll = () => {
    server?.close();
    for (const socket of sockets.splice(0)) socket.close();
  };
  const nextTurnEnd = () => new Promise<void>((resolve) => void onTurnEnd.push(resolve));
  const turnEnded = () => {
    const waiting = onTurnEnd;
    onTurnEnd = [];
    for (const resolve of waiting) resolve();
  };

  /** Codex has a message in this turn. That can be over by the time we hear so. */
  const joined = (turnId: string, message: string): void => {
    if (turnId === lastEnded) return void outbox.push({ type: "answered", messages: [message] });
    inTurn = [...inTurn, message];
    outbox.push({ type: "taken", messages: [message] });
  };
  const settle = (turnId: string) => {
    if (inTurn.length > 0) outbox.push({ type: "answered", messages: inTurn });
    inTurn = [];
    lastEnded = turnId;
  };

  const compactIfFull = async (codex: AppServer, state: CodexEvents) => {
    const { context } = state;
    if (!context?.window) return;
    const limit = codexCompaction.limit({ window: context.window }, tuning.compactAt ?? "usual");
    // Without one it is up to Codex, which has a limit of its own.
    if (limit === undefined || context.used < limit) return;
    quiet = true;
    try {
      const done = nextTurnEnd();
      await codex.request("thread/compact/start", { threadId });
      await done;
    } finally {
      quiet = false;
      // Measured again after the next turn.
      state.context = undefined;
    }
  };

  /** What the next turn has to say about a model it changes to. Codex stays with it, and tells nobody. */
  const takeNextModel = async (codex: AppServer): Promise<{ model?: string }> => {
    const wanted = nextModel;
    nextModel = undefined;
    if (!wanted) return {};
    model = wanted;
    // The old model's may not even exist for the new one.
    if (!tuning.effort) effort = await defaultEffort(codex, wanted).catch(keepEffort);
    outbox.push({ type: "ready", sessionId: threadId, model: botId(options, wanted) });
    return { model: wanted };
  };

  const deliver = async (codex: AppServer, state: CodexEvents, message: AgentMessage) => {
    const input = [{ type: "text", text: message.text, text_elements: [] }];
    const before = interrupts;
    if (state.activeTurn) {
      const over = nextTurnEnd();
      const running = state.activeTurn;
      try {
        await codex.request("turn/steer", { threadId, expectedTurnId: running, input });
        joined(running, message.id);
        return;
      } catch {
        // The turn was just ending, so this message starts the next one.
        if (state.activeTurn) await over;
      }
    }
    if (interrupts === before) await compactIfFull(codex, state);
    if (interrupts !== before) return;
    const change = await takeNextModel(codex);
    const { turn } = await codex.request<{ turn: { id: string } }>("turn/start", {
      threadId,
      input,
      ...change,
      ...(effort ? { effort } : {}),
    });
    // Now rather than at `turn/started`, so a message right behind this one joins the turn.
    if (state.latestTurn !== turn.id) state.activeTurn = turn.id;
    joined(turn.id, message.id);
  };

  const run = async () => {
    if (!options.local && codexAuth() === "none") {
      throw new Error("Codex is not installed or not signed in. Run `npm run codex:setup` on the bot's machine.");
    }
    const codex = await startAppServer({ cwd: options.cwd, signal, modelServer: options.local, env: options.env, keys: options.keys });
    server = codex;
    void codex.exited.then((reason) => {
      outbox.end(signal.aborted ? undefined : new Error(reason));
      turnEnded();
      // Nothing else would: the loop below is waiting for the next message.
      closeAll();
    });
    const params = await threadParams(options, sockets);
    if (signal.aborted) return;
    const opened = await openThread(codex, params, options.resume);
    threadId = opened.thread.id;
    model = opened.model ?? model;
    let missedInstructions = false;
    if (options.resume && options.newInstructions) {
      // Not worth losing the conversation for.
      await tellNewInstructions(codex, threadId, options.instructions).catch((err: unknown) => {
        missedInstructions = true;
        log.error(`Conversation ${threadId} goes on with its old instructions for now`, err);
      });
    }
    if (options.resume && opened.reasoningEffort && !effort) {
      // Possibly from an `/effort` that was cleared since.
      effort = await defaultEffort(codex, model).catch(keepEffort);
    }
    const state = new CodexEvents(threadId, { hasSignIn: !options.local });
    events = state;
    outbox.push({
      type: "ready",
      sessionId: threadId,
      model: opened.model ? botId(options, opened.model) : options.model,
      ...(missedInstructions ? { missedInstructions } : {}),
    });

    codex.onNotification((notification) => {
      const reported = state.translate(notification);
      outbox.push(...(quiet ? reported.filter(({ type }) => SHOWN_WHILE_QUIET.has(type)) : reported));
      if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
        settle((notification.params.turn as { id?: string } | undefined)?.id ?? "");
        turnEnded();
      }
    });
    if (!options.local && codexAuth() === "plan") {
      const show = ({ rateLimits }: { rateLimits?: unknown }) => {
        const usage = codexPlanUsage(rateLimits);
        if (usage) outbox.push({ type: "plan-usage", usage });
      };
      codex.request<{ rateLimits?: unknown }>("account/rateLimits/read").then(show, () => {});
    }

    for await (const message of options.messages) {
      handover = deliver(codex, state, message);
      await handover;
    }
  };

  void run()
    .then(() => outbox.end(), (err: unknown) => outbox.end(err instanceof Error ? err : new Error(String(err))))
    .finally(closeAll);

  return {
    [Symbol.asyncIterator]: () => outbox.read(),
    async interrupt() {
      // Between "start a turn" and its answer there is no turn to name yet.
      if (!events?.activeTurn) await atMost(INTERRUPT_WAIT_MS, handover.catch(() => {}));
      interrupts += 1;
      const turnId = events?.activeTurn;
      if (server && turnId) {
        const over = nextTurnEnd();
        await server.request("turn/interrupt", { threadId, turnId });
        await atMost(INTERRUPT_WAIT_MS, over);
      }
      return { stillQueued: [] };
    },
    async stopSubagent(id) {
      const turnId = events?.agentTurn(id);
      if (!server || !turnId) throw new Error("that subagent is not running");
      await server.request("turn/interrupt", { threadId: id, turnId });
    },
    async retune(next) {
      // Before the conversation is open there is nothing to undo.
      if (next.effort !== tuning.effort) effort = next.effort ?? (server && threadId ? await defaultEffort(server, model) : undefined);
      tuning = next;
    },
    /** A turn keeps the model it started with. One that Codex does not know is that turn's error. */
    async switchModel(id) {
      const wanted = nativeId(options, id) ?? (server && (await usualModel(server, options.cwd)));
      if (!wanted) throw new Error("Codex did not say which model it recommends");
      nextModel = wanted;
    },
  };
}

/** A copy stays on the server the original is on, so Codex has to be told of that. */
export function forkCodexThread(sessionId: string, cwd: string, server?: ModelServer): Promise<string> {
  return withAppServer(cwd, async (codex) => {
    const params = { ...(server ? gatewayParams(server) : {}), threadId: sessionId, cwd, excludeTurns: true };
    const { thread } = await codex.request<OpenedThread>("thread/fork", params);
    return thread.id;
  });
}
