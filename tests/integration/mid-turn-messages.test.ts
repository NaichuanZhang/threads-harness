// What becomes of a message that is sent while Claude works. The bot forgets a
// message once it is answered (db/waiting.ts), so it has to know which turn did.
// The real CLI; only the Messages API is a stand-in.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startClaude } from "../../src/providers/claude/session.js";
import type { AgentEvent, AgentMessage } from "../../src/providers/types.js";
import { dropOwnEnvironment, messagesApi, type Answer } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

let answer: (body: string) => Answer | Promise<Answer>;
const api = messagesApi((body) => answer(body));
let folder: string;

beforeAll(() => api.listen());
afterAll(() => api.close());
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-mid-turn-")));
  vi.stubEnv("HOME", folder);
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

function converse() {
  const waiting: AgentMessage[] = [];
  let wake = () => {};
  const abort = new AbortController();
  const session = startClaude({
    messages: (async function* () {
      while (!abort.signal.aborted) {
        while (waiting.length > 0) yield waiting.shift()!;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    })(),
    cwd: folder, workspace: folder, abort, model: "claude-opus-5-5", instructions: "", tools: {}, tuning: {},
  });
  const events = session[Symbol.asyncIterator]();
  return {
    session,
    say(text: string): string {
      const id = randomUUID();
      waiting.push({ id, text });
      wake();
      return id;
    },
    /** What is reported about messages, up to and including the next that are answered. */
    async untilAnswered(): Promise<AgentEvent[]> {
      const seen: AgentEvent[] = [];
      for (;;) {
        const { value, done } = await events.next();
        if (done) throw new Error("ended before anything was answered");
        if (value.type === "taken" || value.type === "answered") seen.push(value);
        if (value.type === "answered") return seen;
      }
    },
    async stop() {
      abort.abort();
      wake();
      for (;;) if ((await events.next().catch(() => ({ done: true }))).done) return;
    },
  };
}

it("a message sent while a tool runs joins the turn, and is answered with it", async () => {
  const chat = converse();
  let second = "";
  answer = (body) => {
    if (body.includes('"tool_result"')) return { text: body.includes("and this") ? "both" : "only one" };
    setTimeout(() => (second = chat.say("and this")), 300);
    return { tool: "Bash", input: { command: "sleep 1", description: "wait" } };
  };
  const first = chat.say("do that");
  expect(await chat.untilAnswered()).toEqual([
    { type: "taken", messages: [first] },
    { type: "taken", messages: [second] },
    { type: "answered", messages: [first, second] },
  ]);
  await chat.stop();
}, 60_000);

it("a message sent while the last words are written gets a turn of its own", async () => {
  const chat = converse();
  let second = "";
  answer = async (body) => {
    if (body.includes("and this")) return { text: "the second" };
    second = chat.say("and this");
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { text: "the first" };
  };
  const first = chat.say("do that");
  expect(await chat.untilAnswered()).toEqual([{ type: "taken", messages: [first] }, { type: "answered", messages: [first] }]);
  expect(await chat.untilAnswered()).toEqual([{ type: "taken", messages: [second] }, { type: "answered", messages: [second] }]);
  await chat.stop();
}, 60_000);

it("an interrupt says which message it did not reach", async () => {
  const chat = converse();
  let second = "";
  let asked = () => {};
  const working = new Promise<void>((resolve) => (asked = resolve));
  answer = async (body) => {
    if (body.includes("and this")) return { text: "the second" };
    second = chat.say("and this");
    setTimeout(asked, 500);
    return new Promise<Answer>(() => {});
  };
  const first = chat.say("do that");
  const answered = chat.untilAnswered();
  await working;
  expect(await chat.session.interrupt()).toEqual({ stillQueued: [second] });
  expect((await answered).at(-1)).toEqual({ type: "answered", messages: [first] });
  expect((await chat.untilAnswered()).at(-1)).toEqual({ type: "answered", messages: [second] });
  await chat.stop();
}, 60_000);
