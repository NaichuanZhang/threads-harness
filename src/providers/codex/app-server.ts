// ---------------------------------------------------------------------------
// Client for `codex app-server`: JSON messages, one per line, over stdio
// ---------------------------------------------------------------------------

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { CODEX_HOME, codexBinary } from "./install.js";
import { onLine } from "./lines.js";
import type { ModelServer } from "../../shared/local-model.js";

const REQUEST_TIMEOUT_MS = 60_000;
const KILL_AFTER_MS = 3_000;
const STDERR_KEPT = 2_000;
const METHOD_NOT_FOUND = -32601;

/**
 * On a ChatGPT plan Codex can also use the apps connected to that account (mail,
 * files, calendars). Sessions never ask before they act, so those stay off.
 */
const ARGS = ["app-server", "--disable", "apps", "--listen", "stdio://"];
const GATEWAY_KEY = "THREADS_HARNESS_CODEX_GATEWAY_KEY";

function gatewayArgs(server: ModelServer): string[] {
  const url = new URL(server.baseUrl);
  if (!url.pathname.endsWith("/v1")) url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1`;
  return [
    "-c", 'model_provider="threads_harness_gateway"',
    "-c", 'model_providers.threads_harness_gateway.name="Model server"',
    "-c", `model_providers.threads_harness_gateway.base_url=${JSON.stringify(url.href)}`,
    "-c", 'model_providers.threads_harness_gateway.wire_api="responses"',
    "-c", `model_providers.threads_harness_gateway.env_key="${GATEWAY_KEY}"`,
    "-c", "model_providers.threads_harness_gateway.requires_openai_auth=false",
    "-c", "model_providers.threads_harness_gateway.supports_websockets=false",
    "-c", 'web_search="disabled"',
  ];
}

/** How Codex names this app in OpenAI's logs. */
const CLIENT_INFO = { name: "threads_harness", title: "Threads Harness", version: "0.1.0" };

export interface Notification {
  method: string;
  params: Record<string, unknown>;
}

export interface AppServer {
  request<T = Record<string, unknown>>(method: string, params?: object): Promise<T>;
  onNotification(listener: (notification: Notification) => void): void;
  /** Settles when the process is gone, with the reason. */
  exited: Promise<string>;
  close(): void;
}

export interface AppServerOptions {
  cwd: string;
  signal?: AbortSignal;
  modelServer?: ModelServer;
  /** How long an answer may take. Default: a minute. */
  answerWithinMs?: number;
}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** Start Codex and shake hands. Throws when it is not installed or does not start. */
export async function startAppServer(options: AppServerOptions): Promise<AppServer> {
  const bin = codexBinary();
  if (!bin) throw new Error("Codex is not installed. Run `npm run codex:setup` on the bot's machine.");
  const { modelServer } = options;
  if (modelServer) mkdirSync(CODEX_HOME, { recursive: true, mode: 0o700 });

  // Its own process group, so closing it also ends the commands it started.
  const child = spawn(bin, modelServer ? [...gatewayArgs(modelServer), ...ARGS] : ARGS, {
    cwd: options.cwd,
    // The whole environment, like every session.
    env: {
      ...process.env,
      CODEX_HOME,
      DISCORDCLAW_SDK: "1",
      ...(modelServer ? { [GATEWAY_KEY]: modelServer.apiKey } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  const waiting = new Map<number, Waiting>();
  const listeners: ((notification: Notification) => void)[] = [];
  let nextId = 0;
  let stderr = "";
  let gone: string | undefined;

  const exited = new Promise<string>((resolve) => {
    const finish = (reason: string) => {
      if (gone !== undefined) return;
      gone = reason;
      for (const { reject, timer } of waiting.values()) {
        clearTimeout(timer);
        reject(new Error(reason));
      }
      waiting.clear();
      resolve(reason);
    };
    child.on("error", (err) => finish(`Codex did not start: ${err.message}`));
    child.on("exit", (code, signal) => {
      const detail = stderr.trim().split("\n").at(-1) ?? "";
      finish(`Codex stopped (${signal ?? `code ${code}`})${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    });
  });

  child.stderr.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString()).slice(-STDERR_KEPT);
  });
  // A write to a process that just died; `exit` reports it.
  child.stdin.on("error", () => {});

  const send = (message: object) => {
    if (gone === undefined) child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const receive = (message: Incoming) => {
    if (message.method === undefined) {
      const entry = waiting.get(Number(message.id));
      if (!entry) return;
      waiting.delete(Number(message.id));
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message ?? "Codex refused the request"));
      else entry.resolve(message.result);
      return;
    }
    if (message.id !== undefined) {
      // Codex asking us something. Sessions run without approvals, so nothing should.
      console.warn(`[codex] unexpected request ${message.method}`);
      send({ id: message.id, error: { code: METHOD_NOT_FOUND, message: "not supported here" } });
      return;
    }
    for (const listener of listeners) listener({ method: message.method, params: message.params ?? {} });
  };

  onLine(child.stdout, (line) => {
    let message: Incoming;
    try {
      message = JSON.parse(line) as Incoming;
    } catch {
      console.warn(`[codex] ignored a line that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    receive(message);
  });

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      // Already gone.
    }
  };

  const close = () => {
    child.stdin.end();
    signalGroup("SIGTERM");
    // Also when the main process has gone: a command it started may ignore SIGTERM.
    setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS).unref();
  };
  options.signal?.addEventListener("abort", close, { once: true });

  const request = <T>(method: string, params: object = {}): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (gone !== undefined) return reject(new Error(gone));
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`Codex did not answer ${method}`));
      }, options.answerWithinMs ?? REQUEST_TIMEOUT_MS);
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      send({ id, method, params });
    });

  try {
    if (options.signal?.aborted) throw new Error("stopped");
    await request("initialize", { clientInfo: CLIENT_INFO });
    send({ method: "initialized" });
  } catch (err) {
    close();
    throw err;
  }
  return { request, onNotification: (listener) => void listeners.push(listener), exited, close };
}

/** Start an app-server for one errand. */
export async function withAppServer<T>(
  cwd: string,
  work: (codex: AppServer) => Promise<T>,
  answerWithinMs?: number,
  modelServer?: ModelServer,
): Promise<T> {
  const codex = await startAppServer({ cwd, answerWithinMs, modelServer });
  try {
    return await work(codex);
  } finally {
    codex.close();
  }
}
