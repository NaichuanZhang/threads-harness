#!/usr/bin/env node
// Stands in for `codex app-server`: the same messages, scripted by what the user says.
import { appendFileSync } from "node:fs";

if (process.argv.includes("--version")) {
  console.log(process.env.CODEX_SAYS_VERSION ?? "codex-cli 0.0.1");
  process.exit();
}

const log = (entry) => process.env.CODEX_LOG && appendFileSync(process.env.CODEX_LOG, `${JSON.stringify(entry)}\n`);
log({ method: "process/start", params: process.argv.slice(2) });
log({ method: "process/gatewayKey", params: process.env.THREADS_HARNESS_GATEWAY_KEY ?? null });

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const note = (method, params) => send({ method, params });
let threadId = "thread-1";
let turns = 0;
let active;

const usage = (total, last) =>
  note("thread/tokenUsage/updated", {
    threadId,
    tokenUsage: {
      total: { totalTokens: total },
      last: { totalTokens: last, inputTokens: last - 10, cachedInputTokens: 20, outputTokens: 10 },
      modelContextWindow: 1000,
    },
  });

function begin() {
  active = `turn-${++turns}`;
  const id = active;
  // Codex answers the request first and announces the turn after it.
  setImmediate(() => note("turn/started", { threadId, turn: { id } }));
  return id;
}

function end(status = "completed", error = null) {
  const id = active;
  active = undefined;
  note("turn/completed", { threadId, turn: { id, status, error, durationMs: 5 } });
}

function runCommand() {
  const item = { type: "commandExecution", id: "t1", command: "/bin/sh -c 'false'", commandActions: [{ type: "unknown" }] };
  note("item/started", { threadId, turnId: active, item });
  note("item/completed", { threadId, turnId: active, item: { ...item, status: "failed", exitCode: 1 } });
}

function say(text) {
  note("item/completed", { threadId, turnId: active, item: { type: "agentMessage", id: "m", text } });
}

const handlers = {
  initialize: () => ({}),
  "account/rateLimits/read": () => ({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 300 }, secondary: null } }),
  "config/read": () => ({ config: { model_reasoning_effort: null } }),
  "model/list": () => ({ data: [{ model: "gpt-test", defaultReasoningEffort: "low" }] }),
  "thread/start": ({ model = "gpt-test", modelProvider }) => {
    if (modelProvider) threadId = "gateway-1";
    return { thread: { id: threadId }, model, reasoningEffort: null };
  },
  "thread/resume": ({ threadId: id }) => {
    if (id === "gone") throw new Error("no rollout found");
    threadId = id;
    // Codex stores the effort with the conversation.
    return { thread: { id }, model: "gpt-test", reasoningEffort: id === "deep" ? "high" : null };
  },
  "thread/fork": ({ threadId: id, config }) => {
    if (process.env.CODEX_REFUSES_FORKS) throw new Error(`bad config: ${JSON.stringify(config)}`);
    return { thread: { id: `${id}-copy` } };
  },
  "thread/inject_items": () => {
    if (process.env.CODEX_REFUSES_ITEMS) throw new Error("no items today");
    return {};
  },
  "thread/compact/start": () => {
    begin();
    setTimeout(() => {
      const item = { type: "contextCompaction", id: "c1" };
      note("item/started", { threadId, turnId: active, item });
      usage(1000, 100);
      note("item/completed", { threadId, turnId: active, item });
      end();
    }, 20);
    return {};
  },
  "turn/start": ({ input }) => {
    // What was said before Codex joined is no part of the script.
    const text = input[0].text.split("</earlier_conversation>\n\n").at(-1);
    const id = begin();
    if (text.includes("wait")) {
      setTimeout(() => say("waiting"), 20);
      return { turn: { id } };
    }
    setTimeout(() => {
      if (text.includes("crash")) process.exit(3);
      if (text.includes("no key")) {
        const key = process.env.THREADS_HARNESS_GATEWAY_KEY;
        return end("failed", { message: `401 bad key ${key} for http://gateway:3001/secret-path/v1/responses`, codexErrorInfo: "unauthorized" });
      }
      if (text.includes("fail")) return end("failed", { message: "No more plan", codexErrorInfo: "usageLimitExceeded" });
      if (text === "work") {
        runCommand();
        say("done");
        usage(turns * 1000, 130);
        return end();
      }
      say(`answer to ${text}`);
      usage(turns * 1000, text.includes("fill") ? 900 : 100);
      end();
    }, 20);
    return { turn: { id } };
  },
  "turn/steer": ({ input, expectedTurnId }) => {
    const [{ text }] = input;
    if (text.includes("late")) {
      end();
      throw new Error("no active turn");
    }
    if (expectedTurnId !== active) throw new Error("wrong turn");
    say(`also ${text}`);
    usage(turns * 1000, 100);
    end();
    return { turnId: active };
  },
  "turn/interrupt": () => {
    setTimeout(() => end("interrupted"), 20);
    return {};
  },
};

function receive(line) {
  const { id, method, params } = JSON.parse(line);
  log({ method, params });
  if (id === undefined || method === process.env.CODEX_HANGS_AT) return;
  try {
    send({ id, result: handlers[method](params) });
  } catch (err) {
    send({ id, error: { code: -32600, message: err.message } });
  }
}

let rest = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  lines.forEach(receive);
});
