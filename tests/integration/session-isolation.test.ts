// Which notes reach a conversation. The person hosting the bot often uses Claude
// Code too, with private notes in the folders above the session's own and a
// memory it keeps for them.
// The real CLI, started by the real session code. Only the Messages API and the
// Discord channel are stand-ins.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { claudeProjectKey } from "../../src/providers/claude/transcripts.js";

// The CLI inherits this environment. Nothing from the developer's own may send it
// to a real service or change what it loads.
for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC|AWS|CLAUDE|LOCAL_LLM|ROUTER|SDK)|_PROXY$/i.test(name)) delete process.env[name];
}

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

/** Send one message to a new session, and wait until it says `answer` in the channel. */
async function say(home: string, dataDir: string, answer: string | RegExp): Promise<void> {
  vi.stubEnv("HOME", home);
  vi.stubEnv("DISCORDCLAW_DATA_DIR", dataDir);
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(api.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container

  vi.resetModules(); // the data folder is fixed when the modules load
  const { initDb } = await import("../../src/db/index.js");
  initDb();
  sdk = await import("../../src/sdk/session.js");
  const said: string[] = [];
  sdk.submitToSdkSession(
    { id: THREAD, parentId: CHANNEL, send: async (text) => ({ id: String(said.push(text)), edit: async () => {} }), sendTyping: async () => {} },
    { text: "hello", userId: "333333333333333333", userName: "sam" },
  );
  await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(answer)), { timeout: 60_000, interval: 50 });
}

/** The notes the model is shown in a new session. */
async function converse(home: string, dataDir: string): Promise<string[]> {
  write(path.join(dataDir, SESSION, "file.txt"), "text");
  readFirst = realpathSync(path.join(dataDir, SESSION, "file.txt"));
  await say(home, dataDir, /^done$/);
  return [...new Set(requests.join().match(/\[note:[^\]]+\]/g))].map((note) => note.slice(6, -1)).sort();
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

  const shown = await converse(path.join(base, "home"), dataDir);
  expect(shown).toEqual(["session", "workspace"].flatMap((folder) => OWN.map((name) => `${folder}/${name}`)).sort());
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

  await say(base, path.join(base, "data"), /SDK session error.*working directory does not exist/);
}, 90_000);

it.each([
  ["as it is by default", undefined],
  ["with CLAUDE_CODE_DISABLE_AUTO_MEMORY=0 in the shell, which turns it on", "0"],
])("a conversation does not get Claude Code's own memory of the project: %s", async (_name, exported) => {
  vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", exported);
  const dataDir = path.join(base, "data");
  notes(path.join(dataDir, SESSION), "session");
  const memory = `projects/${claudeProjectKey(path.join(dataDir, SESSION))}/memory`;
  write(path.join(base, ".claude", memory, "MEMORY.md"), "[note:auto-memory]");

  expect(await converse(base, dataDir)).toEqual(OWN.map((name) => `session/${name}`).sort());
  // Nor is it told to keep notes there.
  expect(requests.join()).not.toContain(memory);
}, 90_000);
