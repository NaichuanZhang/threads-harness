// Which notes reach a conversation. The person hosting the bot often uses Claude
// Code too, with private notes in the folders above the session's own and a
// memory it keeps for them.
// The real CLI, started by the real session code. Only the Messages API and the
// Discord channel are stand-ins.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { claudeProjectKey } from "../../src/providers/claude/transcripts.js";

// The CLI inherits this environment. Nothing from the developer's own may send it
// to a real service or change what it loads.
for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC|AWS|CLAUDE|LOCAL_LLM|ROUTER|SDK)|_PROXY$/i.test(name)) delete process.env[name];
}

// A test runs in a worker thread, where homedir() does not follow HOME. Without
// this, the bot would look for transcripts in the developer's own home.
vi.mock("node:os", async (orig) => ({ ...((await orig()) as object), homedir: () => process.env.HOME }));

const CHANNEL = "111111111111111111";
const THREAD = "222222222222222222";
const SESSION = `sdk/workspace/sessions/${CHANNEL}/threads/${THREAD}`;

/** Every request the CLI made, as sent. */
const requests: string[] = [];
/** What the model does first: with it, the CLI also adds the rules for that file. */
let readFirst = "";

/** One streamed reply. */
function reply(res: http.ServerResponse, content: object, delta: object, stopReason: string) {
  const message = { id: "msg_1", type: "message", role: "assistant", model: "stand-in", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: content },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

const api = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages?")) return void res.writeHead(404).end("{}");
    requests.push(body);
    if (body.includes('"tool_result"')) return reply(res, { type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn");
    const input = JSON.stringify({ file_path: readFirst });
    reply(res, { type: "tool_use", id: "toolu_1", name: "Read", input: {} }, { type: "input_json_delta", partial_json: input }, "tool_use");
  });
});

let base: string;
let sdk: typeof import("../../src/sdk/session.js");

beforeAll(() => new Promise<void>((ready) => void api.listen(0, "127.0.0.1", ready)));
afterAll(() => void api.close());
beforeEach(() => {
  requests.length = 0;
  base = mkdtempSync(path.join(tmpdir(), "harness-isolation-"));
});
afterEach(async () => {
  await sdk?.stopAllSdkSessions();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

function write(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Every kind of file the CLI reads notes from. */
function notes(folder: string, label: string) {
  for (const name of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/rules/topic/a.md"]) {
    write(path.join(folder, name), `[note:${label}/${name}]`);
  }
  write(path.join(folder, ".claude/rules/b.md"), `---\npaths: "**/*"\n---\n[note:${label}/.claude/rules/b.md]`);
}

/** What the bot and the CLI it starts find around them. */
function surroundings(home: string, dataDir: string) {
  vi.stubEnv("HOME", home);
  vi.stubEnv("DISCORDCLAW_DATA_DIR", dataDir);
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(api.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
}

/** Send one message to the thread, and wait until the bot says `answer` there. */
async function say(dataDir: string, answer: string | RegExp, sdkSessionId?: string): Promise<void> {
  vi.resetModules(); // the data folder is fixed when the modules load
  const { initDb, setChannelConfig } = await import("../../src/db/index.js");
  initDb();
  if (sdkSessionId) setChannelConfig(THREAD, { parentId: CHANNEL, settings: { sdkSessionId } });
  sdk = await import("../../src/sdk/session.js");
  const said: string[] = [];
  sdk.submitToSdkSession(
    { id: THREAD, parentId: CHANNEL, send: async (text) => ({ id: String(said.push(text)), edit: async () => {} }), sendTyping: async () => {} },
    { text: "hello", userId: "333333333333333333", userName: "sam" },
  );
  await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(answer)), { timeout: 60_000, interval: 50 });
}

/** The file the model reads first. */
function fileToRead(dataDir: string) {
  write(path.join(dataDir, SESSION, "file.txt"), "text");
  readFirst = realpathSync(path.join(dataDir, SESSION, "file.txt"));
}

/** The notes in what the model was sent. */
const shown = () => [...new Set(requests.join().match(/\[note:[^\]]+\]/g))].map((note) => note.slice(6, -1)).sort();

/** The notes the model is shown in a new session. */
async function converse(home: string, dataDir: string): Promise<string[]> {
  surroundings(home, dataDir);
  fileToRead(dataDir);
  await say(dataDir, /^done$/);
  return shown();
}

const OWN = ["CLAUDE.md", ".claude/CLAUDE.md", ".claude/rules/topic/a.md", ".claude/rules/b.md"];

it.each([
  // A linked home, and a name with characters that mean something in a pattern.
  ["in the checkout, under the home folder", "home/checkout/data"],
  ["elsewhere, with DISCORDCLAW_DATA_DIR", "disk/..my (old) [bot] {a,b} é..v2/data"],
])("a conversation gets the notes in the workspace, and none from the folders above it: data %s", async (_name, data) => {
  mkdirSync(path.join(base, "real home!"));
  symlinkSync(path.join(base, "real home!"), path.join(base, "home"));
  const dataDir = path.join(base, data);
  for (const folder of [base, path.join(base, "home"), path.dirname(dataDir), dataDir, path.join(dataDir, "sdk")]) {
    notes(folder, `above:${path.basename(folder).replace(/\W+/g, "-")}`);
  }
  notes(path.join(dataDir, "sdk/workspace"), "workspace");
  notes(path.join(dataDir, SESSION), "session");

  expect(await converse(path.join(base, "home"), dataDir)).toEqual(["session", "workspace"].flatMap((folder) => OWN.map((name) => `${folder}/${name}`)).sort());
}, 90_000);

it("a session folder that is a link to another place keeps its own notes", async () => {
  const dataDir = path.join(base, "data");
  const project = path.join(base, "disk/project");
  notes(path.dirname(project), "above:disk");
  notes(project, "session");
  mkdirSync(path.dirname(path.join(dataDir, SESSION)), { recursive: true });
  symlinkSync(project, path.join(dataDir, SESSION));

  expect(await converse(base, dataDir)).toEqual(OWN.map((name) => `session/${name}`).sort());
}, 90_000);

it("a session folder that cannot be made is reported in the channel", async () => {
  const link = path.join(base, "data", SESSION);
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(path.join(base, "disk that is not there"), link);

  surroundings(base, path.join(base, "data"));
  await say(path.join(base, "data"), /SDK session error.*working directory does not exist/);
}, 90_000);

const MEMORY_ON = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" };

it.each([
  ["as it is by default", {}, {}],
  ["with CLAUDE_CODE_DISABLE_AUTO_MEMORY=0 in the shell, which turns it on", MEMORY_ON, {}],
  // The CLI puts this over its environment.
  ["with the same 0 in ~/.claude.json", {}, MEMORY_ON],
])("a conversation does not get Claude Code's own memory of the project: %s", async (_name, shell, claudeJson) => {
  for (const [name, value] of Object.entries(shell)) vi.stubEnv(name, value);
  write(path.join(base, ".claude.json"), JSON.stringify({ env: claudeJson }));
  const dataDir = path.join(base, "data");
  notes(path.join(dataDir, SESSION), "session");
  const memory = `projects/${claudeProjectKey(path.join(dataDir, SESSION))}/memory`;
  write(path.join(base, ".claude", memory, "MEMORY.md"), "[note:auto-memory]");

  expect(await converse(base, dataDir)).toEqual(OWN.map((name) => `session/${name}`).sort());
  // Nor is it told to keep notes there.
  expect(requests.join()).not.toContain(memory);
}, 90_000);

it("a conversation from before these notes were left out is resumed without them", async () => {
  const dataDir = path.join(base, "data");
  const cwd = path.join(dataDir, SESSION);
  notes(base, "above");
  notes(path.join(dataDir, "sdk/workspace"), "workspace");
  notes(cwd, "session");
  const project = path.join(base, ".claude/projects", claudeProjectKey(cwd));
  write(path.join(project, "memory/MEMORY.md"), "[note:auto-memory]");
  surroundings(base, dataDir);
  fileToRead(dataDir);

  let id = "";
  for await (const message of query({
    prompt: "the word is marzipan",
    options: { cwd, settingSources: ["project"], permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true },
  })) if (message.type === "result") id = message.session_id;
  expect(shown()).toEqual(expect.arrayContaining(["above/.claude/CLAUDE.md", "above/.claude/rules/b.md", "auto-memory"]));
  // A subagent can be woken again too, and has a transcript of its own.
  const transcript = path.join(project, `${id}.jsonl`);
  const subagent = path.join(project, id, "subagents/agent-1.jsonl");
  mkdirSync(path.dirname(subagent), { recursive: true });
  // The stand-in model gets the CLI to do neither of these: recall one memory, and crash while it writes.
  const recalled = { type: "relevant_memories", memories: [{ path: path.join(project, "memory/a.md"), content: "[note:auto-memory/a.md]" }] };
  const cutOff = '{"type":"attachment","attachment":{"type":"instructions","files":[{';
  writeFileSync(subagent, `${readFileSync(transcript, "utf-8")}${JSON.stringify({ type: "attachment", attachment: recalled })}\n${cutOff}`);

  requests.length = 0;
  await say(dataDir, /^done$/, id);
  expect(shown()).toEqual(["session", "workspace"].flatMap((folder) => OWN.map((name) => `${folder}/${name}`)).sort());
  expect(requests[0]).toContain("the word is marzipan");
  const cleaned = readFileSync(subagent, "utf-8");
  expect(cleaned.endsWith(`\n${cutOff}`)).toBe(true);
  const attached = cleaned.split("\n").filter((line) => line.includes('"attachment"')).join();
  expect(attached).toContain("[note:session/CLAUDE.md]");
  expect(attached).not.toMatch(/\[note:(above|auto-memory)/);
}, 90_000);

it("/logs says in which conversation old private notes could not be taken out", async () => {
  const dataDir = path.join(base, "data");
  const cwd = path.join(dataDir, SESSION);
  surroundings(base, dataDir);
  mkdirSync(cwd, { recursive: true });
  const id = "44444444-4444-4444-8444-444444444444";
  const transcript = path.join(base, ".claude/projects", claudeProjectKey(cwd), `${id}.jsonl`);
  const attachment = { type: "instructions", files: [{ path: path.join(base, "CLAUDE.md"), content: "[note:above]" }] };
  write(transcript, JSON.stringify({ type: "attachment", attachment }));
  mkdirSync(`${transcript}.tmp`); // where the cleaned one is written first

  vi.resetModules();
  const { initDb } = await import("../../src/db/index.js");
  initDb();
  const { startClaude } = await import("../../src/providers/claude/session.js");
  const { getRecentLogs } = await import("../../src/logging/queries.js");
  const { formatLogs } = await import("../../src/bot/logs-list.js");
  const options = { messages: (async function* () {})(), cwd, workspace: path.join(dataDir, "sdk/workspace"), abort: new AbortController(), model: "stand-in", instructions: "", tools: {}, tuning: {} };
  startClaude({ ...options, resume: id }, (() => (async function* () {})()) as never);

  const logs = formatLogs(getRecentLogs({ sinceMs: 60_000, limit: 10 }));
  expect(logs).toContain("**claude**");
  expect(logs).toContain(id);
  expect(logs).toContain("EISDIR");
});
