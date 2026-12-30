// When the real CLI summarises a conversation. Only the Messages API is a stand-in,
// which says how many tokens each request had. The bot works out the limit itself
// (providers/claude/compaction.ts), from a rule that no document promises.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { claudeCompaction } from "../../src/providers/claude/compaction.js";
import { startClaude } from "../../src/providers/claude/session.js";
import type { CompactAt } from "../../src/providers/compact-at.js";
import type { AgentEvent, StartOptions } from "../../src/providers/types.js";
import { compactAtNow } from "../../src/sdk/tuning.js";
import { getModelServer, type ModelServer } from "../../src/shared/local-model.js";
import { dropOwnEnvironment, messagesApi, type Answer, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

const TIMEOUT_MS = 60_000;
/** The CLI adds an estimate of what came since the last reply, here a few words. */
const NEAR = 1_500;

/** What the model answers in each conversation, by the name in its instructions. */
const scripts = new Map<string, (request: MessagesRequest) => Answer>();
const isSummary = ({ messages }: MessagesRequest) => /detailed summary/i.test(JSON.stringify(messages.at(-1)));
const api = messagesApi((body) => {
  const name = /conversation-[\w-]+/.exec(body)?.[0];
  const request = JSON.parse(body) as MessagesRequest;
  if (isSummary(request)) return { text: "<summary>We ran a command.</summary>", tokens: 1_000 };
  return (name && scripts.get(name)?.(request)) || { text: "ok" };
});
let home: string;

beforeAll(async () => {
  await api.listen();
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-compaction-cli-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
});
afterAll(() => {
  api.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

type Setup = Partial<Pick<StartOptions, "model" | "modelWindows" | "local" | "tuning">>;

/** Say something, and collect what is reported until it is answered. */
function converse(name: string, setup: Setup) {
  const waiting = ["go"];
  let wake = () => {};
  const abort = new AbortController();
  const session = startClaude({
    messages: (async function* () {
      while (!abort.signal.aborted) {
        while (waiting.length > 0) yield { id: randomUUID(), text: waiting.shift()! };
        await new Promise<void>((resolve) => (wake = resolve));
      }
    })(),
    cwd: home, workspace: home, abort, model: "claude-opus-5-5", instructions: name, tools: {}, tuning: {}, ...setup,
  });
  const events = session[Symbol.asyncIterator]();
  return {
    session,
    say: (text: string) => void (waiting.push(text), wake()),
    async answered(): Promise<AgentEvent[]> {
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

/** What happened in a turn, in short. */
const story = (seen: AgentEvent[]) =>
  seen.flatMap((event) => (event.type === "tool" ? ["tool"] : event.type === "compacted" ? ["summary"] : event.type === "text" ? [event.text] : []));

/** The model runs a command per size, and says that its request had that many tokens. */
const working = (...sizes: number[]) => (): Answer => {
  const tokens = sizes.shift();
  return tokens === undefined ? { text: "done", tokens: 2_000 } : { tool: "Bash", input: { command: "true", description: "x" }, tokens };
};
/** Behind LiteLLM: the start of a reply does not say yet how many tokens came from the cache. */
const late = (answer: () => Answer) => (): Answer => ({ ...answer(), late: true });

const server = (contextTokens: number, lean: boolean): ModelServer => ({ ...getModelServer("local"), baseUrl: api.url(), contextTokens, lean });

interface Row extends Omit<Setup, "local" | "tuning"> {
  compactAt?: CompactAt;
  local?: () => ModelServer;
  isLate?: boolean;
  /** The operator's window and percentage. */
  env?: [window: string, percent?: string];
}
const LARGE = { "claude-opus-5-5": 1_000_000 };
/** What a proxy lists, the usual small model included. */
const LIST = { ...LARGE, "claude-haiku-4-5": 200_000, "some-proxy-model": 128_000, "some-small-model": 64_000 };
const opus = { model: "claude-opus-5-5", modelWindows: LIST };
const haiku = { model: "claude-haiku-4-5", modelWindows: LIST };

it.concurrent.each<[who: string, setup: Row, limit: number]>([
  ["a 1M model", opus, 300_000],
  ["a 200K model", haiku, 140_000],
  ["a 200K model that nobody told us of", { model: "claude-haiku-4-5", modelWindows: LARGE }, 140_400],
  ["the newest model", { model: "claude-opus-5-6", modelWindows: { "claude-opus-5-6": 1_000_000 } }, 300_000],
  ["one the CLI does not know", { model: "some-proxy-model", modelWindows: LIST }, 90_000],
  ["a small one it does not know", { model: "some-small-model", modelWindows: LIST }, 31_000],
  ["the large one of two sizes", { model: "claude-opus-5-5[1m]", modelWindows: { "claude-opus-5-5": 200_000, "claude-opus-5-5[1m]": 1_000_000 } }, 300_000],
  ["the small one of two sizes", { model: "bedrock-claude-opus-5-5", modelWindows: { "bedrock-claude-opus-5-5": 200_000, "bedrock-claude-opus-5-5-1m": 1_000_000 } }, 140_000],
  ["one whose size comes late", { ...haiku, isLate: true }, 140_000],
  ["a low share", { ...opus, compactAt: 15 }, 150_000],
  ["a high share", { ...opus, compactAt: 60 }, 600_000],
  ["nearly all of a large model", { ...opus, compactAt: 90 }, 900_000],
  ["nearly all of a 200K model", { ...haiku, compactAt: 80 }, 160_000],
  ["more than there is room for", { ...haiku, compactAt: 95 }, 167_000],
  ["a server", { local: () => server(131_072, false) }, 91_750],
  ["a server with a share", { local: () => server(131_072, false), compactAt: 75 }, 98_304],
  ["a small server", { local: () => server(65_536, true) }, 44_344],
  ["the smallest server", { local: () => server(32_768, true) }, 11_576],
  // By the operator's variables.
  ["the operator's percentage", { ...opus, env: ["", "80"] }, 304_000],
  ["a window in thousands", { ...opus, env: ["150k"] }, 104_000],
  ["a window below the smallest", { ...haiku, env: ["20000"] }, 64_000],
  ["a lower percentage", { ...haiku, env: ["", "50"] }, 90_000],
  ["a server by the operator's percentage", { local: () => server(131_072, false), env: ["150000", "80"] }, 98_304],
])("%s is summarised at the limit the bot works out", async (who, { env, isLate, local, compactAt, ...setup }, limit) => {
  const name = `conversation-${who.replaceAll(" ", "-").replaceAll("'", "")}`;
  // The CLI does not summarise a conversation of one or two replies.
  const answers = working(1_000, 1_000, limit - NEAR, limit + NEAR);
  scripts.set(name, isLate ? late(answers) : answers);
  // Read when the session starts, before anything else runs.
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", env?.[0] ?? "");
  vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", env?.[1] ?? "");
  const at = compactAt ?? compactAtNow();
  const chat = converse(name, { ...setup, local: local?.(), tuning: { compactAt: at } });
  const { model, modelWindows, local: on } = { local: local?.(), ...setup };
  const room = on ? claudeCompaction.serverRoom(on) : claudeCompaction.cloudRoom(modelWindows?.[model!], at);
  const expected = claudeCompaction.limit(room, at);
  const seen = await chat.answered();
  await chat.stop();

  expect(story(seen)).toEqual(["tool", "tool", "tool", "tool", "done", "summary"]);
  const summary = seen.find((event) => event.type === "compacted");
  expect(summary).toMatchObject({ after: 2_001 });
  expect(seen.find((event) => event.type === "turn-end")).toMatchObject({ usage: { contextTokens: 2_001 } });
  expect(Math.abs((summary as { before: number }).before - (limit + NEAR))).toBeLessThan(NEAR);
  // What the bot says. Of a model that nobody told us of it knows less than the CLI, which then says so.
  const end = seen.find((event) => event.type === "turn-end") as { usage: { window: number } };
  if (on || modelWindows?.[model!]) expect(expected).toBe(limit);
  // Never less than the bot counts with, or it would go by that from then on.
  if (modelWindows?.[model!]) expect(end.usage.window).toBeGreaterThanOrEqual(modelWindows[model!]!);
}, TIMEOUT_MS);

it("goes by the new model after a change while it runs", async () => {
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "");
  const small = claudeCompaction.limit({ window: 128_000 }, "usual")!;
  scripts.set("conversation-switch", working(1_000, 1_000, small + NEAR));
  const chat = converse("conversation-switch", { modelWindows: { "claude-opus-5-5": 1_000_000, "some-proxy-model": 128_000 } });
  expect(story(await chat.answered())).toEqual(["tool", "tool", "tool", "done"]);

  await chat.session.switchModel("some-proxy-model");
  scripts.set("conversation-switch", working(small - NEAR, small + NEAR));
  chat.say("go on");
  const seen = await chat.answered();
  await chat.stop();
  expect(story(seen)).toEqual(["tool", "tool", "done", "summary"]);
  // It takes a model it does not know for a large one.
  expect(seen.find((event) => event.type === "turn-end")).toMatchObject({ usage: { window: 1_000_000 } });
}, TIMEOUT_MS);

it.concurrent.each<[change: string, setup: Setup, from: CompactAt, to: number, limit: number]>([
  ["a lower share", opus, "usual", 20, 200_000],
  ["a higher share", opus, 25, 30, 300_000],
  ["a lower share of a 200K model", haiku, "usual", 50, 100_000],
  ["a share instead of the operator's variables", haiku, "env", 60, 120_000],
])("takes %s while it runs", async (change, setup, from, to, limit) => {
  const name = `conversation-live-${change.replaceAll(" ", "-").replaceAll("'", "")}`;
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "");
  vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "");
  const old = claudeCompaction.limit(claudeCompaction.cloudRoom(setup.modelWindows?.[setup.model!], from), from)!;
  // Up to where neither of the two makes one necessary.
  scripts.set(name, working(1_000, 1_000, Math.min(old, limit) - NEAR));
  const chat = converse(name, { ...setup, tuning: { compactAt: from } });
  expect(story(await chat.answered())).toEqual(["tool", "tool", "tool", "done"]);

  await chat.session.retune({ compactAt: to });
  scripts.set(name, working(limit - NEAR, limit + NEAR));
  chat.say("go on");
  const seen = await chat.answered();
  await chat.stop();
  expect(story(seen)).toEqual(["tool", "tool", "done", "summary"]);
}, TIMEOUT_MS);

it("summarises a conversation that is over the new limit before the next reply", async () => {
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "");
  const name = "conversation-over";
  scripts.set(name, (() => {
    const answers = [...[1_000, 1_000, 260_000].map((tokens) => ({ tool: "Bash", input: { command: "true", description: "x" }, tokens })), { text: "done", tokens: 260_000 }];
    return () => answers.shift() ?? { text: "fine", tokens: 2_000 };
  })());
  const chat = converse(name, opus);
  expect(story(await chat.answered())).toEqual(["tool", "tool", "tool", "done"]);
  await chat.session.retune({ compactAt: 25 });
  chat.say("go on");
  const seen = await chat.answered();
  await chat.stop();
  // Reported once the reply says how much the summary left.
  expect(story(seen)).toEqual(["fine", "summary"]);
}, TIMEOUT_MS);

it("says which setting to change when the CLI gives up", async () => {
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "100000");
  scripts.set("conversation-full", working(...Array<number>(30).fill(66_000)));
  const chat = converse("conversation-full", { tuning: { compactAt: "env" } });
  const seen = await chat.answered();
  await chat.stop();
  const said = seen.findLast((event) => event.type === "text");
  const end = seen.find((event) => event.type === "turn-end");
  expect(end).toMatchObject({ error: expect.stringContaining("Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (now 100000) in .env") });
  // The CLI says it twice. In the same words, so the channel gets it once.
  expect(said).toEqual({ type: "text", isError: true, text: (end as { error: string }).error });
  expect(seen.filter((event) => event.type === "compacted")).toMatchObject([{ after: 66_001 }, { after: 66_001 }, { after: 66_001 }]);
}, TIMEOUT_MS);
