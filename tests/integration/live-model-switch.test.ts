// Changing the model and the effort of a Claude that runs. The real CLI; only the
// Messages API is a stand-in, so this sees which model every request asks for.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startClaude } from "../../src/providers/claude/session.js";
import type { AgentEvent, AgentMessage } from "../../src/providers/types.js";
import { dropOwnEnvironment, messagesApi, type Answer, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";

let answer: (request: MessagesRequest, body: string) => Answer | Promise<Answer>;
/** The conversation's own requests: the CLI also has small ones of its own, without tools. */
let asked: MessagesRequest[] = [];
const api = messagesApi(
  (body) => {
    const request = JSON.parse(body) as MessagesRequest;
    if (!request.tools?.length) return { text: "ok" };
    asked.push(request);
    return answer(request, body);
  },
  (model) => model !== "claude-unknown-1",
);
let folder: string;

beforeAll(() => api.listen());
afterAll(() => api.close());
beforeEach(() => {
  asked = [];
  answer = () => ({ text: "fine" });
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-live-switch-")));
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
    cwd: folder, workspace: folder, abort, model: OPUS, instructions: "", tools: {}, tuning: {},
  });
  const events = session[Symbol.asyncIterator]();
  return {
    session,
    /** Say something, and collect what happens until it is answered. */
    async turn(text: string): Promise<AgentEvent[]> {
      waiting.push({ id: randomUUID(), text });
      wake();
      const seen: AgentEvent[] = [];
      for (;;) {
        const { value, done } = await events.next();
        if (done) throw new Error("ended before the message was answered");
        seen.push(value);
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
const readyOn = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "ready" ? [event.model] : []));

it("asks another model from the next message on, with everything said before, and says which", async () => {
  const chat = converse();
  expect(readyOn(await chat.turn("first question"))).toEqual([OPUS]);
  await chat.session.switchModel(SONNET);
  expect(readyOn(await chat.turn("second question")).at(-1)).toBe(SONNET);
  expect(asked.map(({ model }) => model)).toEqual([OPUS, SONNET]);
  expect(JSON.stringify(asked[1].messages)).toMatch(/first question[\s\S]*fine[\s\S]*second question/);
  await chat.stop();
}, 60_000);

it("changes in the middle of a turn, for what comes after the running tool", async () => {
  const chat = converse();
  answer = (_request, body) => {
    if (body.includes('"tool_result"')) return { text: "done" };
    setTimeout(() => void chat.session.switchModel(SONNET), 100);
    return { tool: "Bash", input: { command: "sleep 1", description: "wait" } };
  };
  const events = await chat.turn("do that");
  expect(asked.map(({ model }) => model)).toEqual([OPUS, SONNET]);
  expect(readyOn(events)).toEqual([OPUS, SONNET]);
  await chat.stop();
}, 60_000);

it("refuses a model the API does not have, and goes on with the old one", async () => {
  const chat = converse();
  await chat.turn("first question");
  await expect(chat.session.switchModel("claude-unknown-1")).rejects.toThrow();
  expect(readyOn(await chat.turn("second question")).at(-1)).toBe(OPUS);
  expect(asked.map(({ model }) => model)).toEqual([OPUS, OPUS]);
  await chat.stop();
}, 60_000);

it("changes the effort, and goes back to the model's own", async () => {
  const chat = converse();
  await chat.turn("one");
  await chat.session.retune({ effort: "low" });
  await chat.turn("two");
  await chat.session.retune({});
  await chat.turn("three");
  const [own, low, back] = asked.map(({ output_config }) => output_config?.effort);
  expect(low).toBe("low");
  expect(own).not.toBe("low");
  expect(back).toBe(own);
  await chat.stop();
}, 60_000);
