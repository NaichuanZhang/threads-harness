// One test per small repair. Everything runs through the real entry points; the
// only stand-ins are the Agent SDK's query() and the Discord objects.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Collection, MessageType } from "discord.js";
import express from "express";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

// `npm test` in the live checkout must not touch the bot's own jobs, notes or database.
vi.mock("../../src/shared/paths.js", async (orig) => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...((await orig()) as object), DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-test-")) };
});

// evolve runs this suite with the live bot's settings.
for (const key of Object.keys(process.env)) if (/^(SDK|PILOT|ROUTER|ANTHROPIC|MENTION|LOCAL_LLM|EVOLUTION|NOTION|GATEWAY)_/.test(key)) delete process.env[key];
// The router's judge must not reach the network from a test.
process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
process.env.ANTHROPIC_AUTH_TOKEN = "test";

type Handed = { message: { content: unknown } };
interface Child { options: Record<string, any>; heard: string[] }
const children: Child[] = [];
/** Goes up whenever a child hears something or Discord is shown something. */
let moves = 0;
/** What the next child does once it has its first message. */
let script: "listen" | "answer" | "ask-then-listen" | "ask-then-crash" = "listen";
/** Ends the child of "ask-then-crash". */
let crash = () => {};
/** A child that was told to end is gone when this resolves. */
let lingers: Promise<void> | undefined;
/** The model the child reports, when it is not the one it was given. */
let reports: string | undefined;
/** What the CLI says when it begins a turn, and when it ends one. */
const base = { parent_tool_use_id: null, session_id: "s1" };
const begins = (model = "claude-opus-5-5") => ({ type: "system", subtype: "init", ...base, model, tools: [], capabilities: [] });
const ends = { type: "result", subtype: "success", is_error: false, ...base, result: "ok" };

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<Handed>; options: Record<string, any> }) => {
    const child: Child = { options, heard: [] };
    children.push(child);
    const mode = script;
    const end = lingers;
    lingers = undefined;
    const tool = (id: string, name: string, input: object) => ({ type: "assistant", ...base, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
    const gen = (async function* () {
      if (options.resume === "dead-session") {
        // What the CLI does with a pruned transcript: a result, no init, exit 1.
        for await (const _ of prompt) break;
        yield { type: "result", subtype: "error_during_execution", is_error: true, ...base, result: "No conversation found with session ID: dead-session" };
        throw new Error("Claude Code process exited with code 1");
      }
      const init = () => begins(reports ?? options.env?.ANTHROPIC_MODEL);
      let inTurn = mode === "listen";
      if (inTurn) yield init();
      for await (const m of prompt) {
        moves++;
        child.heard.push(JSON.stringify(m.message.content));
        if (!inTurn) yield init(); // the CLI sends it at every turn
        inTurn = mode !== "answer";
        if (mode === "answer") yield ends;
        if (mode === "ask-then-listen" || mode === "ask-then-crash") yield tool("q1", "mcp__discordclaw__ask_user", {});
        if (mode === "ask-then-crash") await new Promise((_, reject) => { crash = () => reject(new Error("Claude Code process exited with code 1")); });
      }
      await end;
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {} });
  },
}));

const { initDb, setChannelConfig } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { handleMessage, registerBotThread, setMessageClient } = await import("../../src/bot/messages.js");
const { handleDiscordTool, setDiscordClient } = await import("../../src/agent/tools.js");
const sdk = await import("../../src/sdk/session.js");
const questions = await import("../../src/agent/questions.js");
const { createApiRouter } = await import("../../src/gateway/api.js");
const { slashCommands } = await import("../../src/bot/commands.js");
const { crashAlert } = await import("../../src/daemon/crash-alert.js");

const wait = (ms = 3) => new Promise((r) => setTimeout(r, ms));
// Both count turns of the event loop, not time: a slow or busy machine takes longer instead of failing.
const until = async (ready: () => unknown) => { for (let i = 0; !ready(); i++) { if (i > 3_000) throw new Error(`never happened: ${ready}`); await wait(); } };
/** Until nothing has moved for a while. */
const settled = async () => { for (let still = 0, seen = moves; still < 15; still++) { await wait(); if (moves !== seen) { still = 0; seen = moves; } } };
const heard = () => children.reduce((n, c) => n + c.heard.length, 0);
const text = (p: unknown) => (typeof p === "string" ? p : ((p as { content?: string }).content ?? JSON.stringify(p)));

/** A thread the bot owns, with everything it was shown. */
function thread(id: string, name = "t") {
  const shown: string[] = [];
  const reactions: string[] = [];
  registerBotThread(id);
  const channel = {
    id, parentId: "chan1", name, type: 11, ownerId: "bot1", guildId: "g1",
    isDMBased: () => false, isThread: () => true, isTextBased: () => true, sendTyping: async () => {},
    send: async (p: unknown) => { moves++; const i = shown.push(text(p)) - 1; return { id: String(i), edit: async (q: unknown) => { moves++; shown[i] = text(q); } }; },
  };
  let n = 0;
  const say = async (content: string, type = MessageType.Default, files: string[] = []) => {
    const before = heard();
    await handleMessage({
      id: `${id}-${++n}`, type, system: type !== MessageType.Default, content, embeds: [], guildId: "g1", channelId: id, channel,
      author: { id: OPERATOR, bot: false, tag: "someone", username: "someone", displayName: "someone" },
      flags: { has: () => false }, attachments: new Collection(files.map((url) => [url, { name: "picture.png", url, size: 6 }])), mentions: { has: () => false },
      react: async (e: string) => void reactions.push(e), reply: async () => {},
    } as never);
    if (type === MessageType.Default) await until(() => heard() > before);
    await settled();
  };
  return { shown, reactions, say, channel };
}
const OPERATOR = "42";
const last = () => children[children.length - 1]!;

beforeAll(() => { initDb(); setMessageClient({ user: { id: "bot1" } } as never); });
afterEach(async () => { await sdk.stopAllSdkSessions(); script = "listen"; reports = undefined; });
afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

it("the dashboard editor gets a long note whole, so Save keeps it whole", async () => {
  const rel = "memory/long-note.md";
  const file = path.join(DATA_DIR, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n"));
  const app = express().use(express.json()).use("/api", createApiRouter({ cronService: {}, skillService: { list: () => [] } } as never));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/memory/${encodeURIComponent(rel)}`;
    const { content } = (await (await fetch(url)).json()) as { content: string };
    await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }) });
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(120);
  } finally { server.close(); rmSync(file, { force: true }); }
});

it("a conversation does not load the bot's own developer docs", async () => {
  await thread("t-docs").say("hello");
  const { claudeMdExcludes } = last().options.settings as { claudeMdExcludes: string[] };
  const root = path.resolve(import.meta.dirname, "../..");
  expect(claudeMdExcludes).toEqual([path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md")]);
});

it.each([
  ["an interrupt", "ask-then-listen", () => sdk.interruptSdkSession("t-question")],
  ["a crash", "ask-then-crash", () => crash()],
] as const)("after %s, the next message is a message and not an answer", async (_name, mode, end) => {
  script = mode;
  const t = thread("t-question");
  await t.say("plan my week");
  const row = questions.createQuestion({ channelId: "t-question", userId: OPERATOR, question: "Which day?", options: ["Mon", "Tue"] });
  const answer = questions.waitForAnswer(row, 300);
  await end(); script = "listen";
  expect(await answer).toBeNull();
  expect(questions.getQuestion(row.id)?.status).toBe("cancelled");
  await t.say("forget it, book the dentist");
  expect(last().heard.join()).toContain("book the dentist");
  expect(t.reactions).not.toContain("✅");
});

it("/stop ends the open question at once, and never one of the next session", async () => {
  script = "ask-then-listen";
  let gone = () => {};
  lingers = new Promise<void>((r) => { gone = r; });
  const t = thread("t-stopped");
  await t.say("plan my week");
  const ask = () => questions.createQuestion({ channelId: "t-stopped", userId: OPERATOR, question: "Which day?", options: ["Mon", "Tue"] });
  const answer = questions.waitForAnswer(ask(), 300);
  const stopped = sdk.stopSdkSession("t-stopped"); // its process takes 2 s to end
  await t.say("forget it, book the dentist");
  expect(await answer).toBeNull();
  expect(last().heard.join()).toContain("book the dentist");
  const next = ask();
  void questions.waitForAnswer(next, 300);
  gone(); await stopped;
  expect(questions.getQuestion(next.id)?.status).toBe("pending");
  expect(sdk.hasLiveSdkSession("t-stopped")).toBe(true);
});

it("/stop in the channel ends the questions of all its threads at once", async () => {
  script = "ask-then-listen";
  let gone = () => {};
  lingers = new Promise<void>((r) => { gone = r; });
  const rows = [];
  for (const id of ["t-stop-first", "t-stop-second"]) {
    await thread(id).say("plan my week");
    rows.push(questions.createQuestion({ channelId: id, userId: OPERATOR, question: "Which day?", options: ["Mon", "Tue"] }));
    void questions.waitForAnswer(rows.at(-1)!, 300);
  }
  const stopped = sdk.stopSdkSessionsUnder("chan1"); // the first one's process takes 2 s to end
  await settled();
  expect(rows.map((r) => questions.getQuestion(r.id)?.status)).toEqual(["cancelled", "cancelled"]);
  gone();
  expect(await stopped).toBe(2);
});

const cards: string[] = [];
const card = { id: "m1", edit: async (p: { embeds: Array<{ data: { footer: { text: string } } }> }) => void cards.push(p.embeds[0]!.data.footer.text) };

it("a card that arrives after the interrupt is cancelled too", async () => {
  cards.length = 0;
  let arrive = () => {};
  setDiscordClient({ channels: { fetch: async () => ({ send: () => new Promise((r) => { arrive = () => r(card); moves++; }) }) } });
  const asked = handleDiscordTool("ask_user", { question: "Which day?", channel_id: "t-late" });
  await settled();
  questions.cancelQuestionsFor("t-late");
  arrive();
  expect(JSON.parse(await asked)).toMatchObject({ answered: false, status: "cancelled" });
  expect(cards).toEqual(["⏹️ Cancelled"]);
});

it("a question belongs to the session that asked it, and its card says it was cancelled", async () => {
  const t = thread("t-host");
  await t.say("hello");
  cards.length = 0;
  setDiscordClient({ channels: { fetch: async () => ({ send: async () => card }) } });
  const asked = handleDiscordTool("ask_user", { question: "Which day?", channel_id: "t-host", asked_from: "t-asker" });
  await until(() => questions.findLiveQuestionForMessage("t-host", OPERATOR));
  await sdk.stopSdkSession("t-host"); // idle close of the thread it was posted in
  expect(questions.findLiveQuestionForMessage("t-host", OPERATOR)).not.toBeNull();
  questions.cancelQuestionsFor("t-asker");
  expect(JSON.parse(await asked)).toMatchObject({ answered: false, status: "cancelled" });
  expect(cards).toEqual(["⏹️ Cancelled"]);
});

it("a thread is told its model once, and again only when it changes", async () => {
  script = "answer";
  const t = thread("t-line");
  const lines = () => t.shown.filter((m) => m.includes("running on")).length;
  await t.say("hello"); await t.say("and you?");
  expect(lines()).toBe(1);
  reports = "anthropic.claude-haiku-5-5";
  await t.say("still there?");
  expect(lines()).toBe(2);
});

it("a thread rename or a pin is not a prompt", async () => {
  const t = thread("t-rename");
  const before = children.length;
  await t.say("Trip to Lisbon", MessageType.ChannelNameChange);
  expect(children).toHaveLength(before);
});

it("a message that finds its old session gone still gets through", async () => {
  setChannelConfig("t-dead", { settings: { sdkSessionId: "dead-session" } });
  const t = thread("t-dead");
  await t.say("what did we decide?");
  expect(last().options.resume).toBeUndefined();
  expect(last().heard.join()).toContain("what did we decide?");
});

it("a crash alert fits in a Discord message and keeps the newest lines", () => {
  const log = Array.from({ length: 50 }, (_, i) => `[stderr] at step ${i} (src/some/file.ts:${i}:1) \`\`\``).join("\n");
  const alert = crashAlert(["🔴 **crashed**", "Exit code: 1"], log);
  expect(alert.length).toBeLessThanOrEqual(2000);
  expect(alert).toMatch(/^🔴 \*\*crashed\*\*\nExit code: 1\n/);
  expect(alert).toContain("at step 49");
  expect(alert.split("```")).toHaveLength(3); // one block, whatever the log holds
});

it("when a change fails its tests, the bot is told which test and why", () => {
  // The very words and the very cut of the gate in engine.ts, on two small test files that talk a lot.
  const gate = readFileSync("src/evolution/engine.ts", "utf8");
  const words = JSON.parse(gate.match(/execFileAsync\("npx", (\["vitest".*?\])/)![1]) as string[];
  const shown = Number(gate.match(/tests failed in worktree:\\n\$\{output\.slice\(0, (\d+)\)/)![1]);
  const dir = path.join(DATA_DIR, "gate");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "chatty.test.js"), 'for (let i = 0; i < 90; i++) it(`works ${i}`, () => { console.log("a line of the log ".repeat(9)); console.error("one of the errors it expects ".repeat(9)); });');
  const talk = 'for (let i = 0; i < 90; i++) console.log("a line of the log ".repeat(9));';
  writeFileSync(path.join(dir, "feature.test.js"), `it("my new feature", () => { ${talk} throw new Error("the reason"); });`);
  // Without this session's own variables: started by an agent, vitest is brief by itself.
  const run = spawnSync("npx", [...words, "--globals", "--root", dir], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } });
  expect(run.status).toBe(1);
  const [first, then] = gate.match(/err\.(\w+) \|\| ""\) \+ "\\n" \+ \(err\.(\w+) \|\| ""\);\n *throw new Error\(`Integration/)!.slice(1) as Array<"stdout" | "stderr">;
  const told = `${run[first!]}\n${run[then!]}`.slice(0, shown);
  expect(told).toContain("my new feature");
  expect(told).toContain("the reason");
}, 30_000);

it("/help is gone from the command list", () => {
  expect(slashCommands.map((c) => c.name)).not.toContain("help");
});
