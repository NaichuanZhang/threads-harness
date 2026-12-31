// Which notes reach a conversation. The person hosting the bot often uses Claude
// Code too, with private notes in the folders above the session's own and a
// memory it keeps for them.
// The real CLI, started by the real session code. Only the Messages API and the
// Discord channel are stand-ins.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { claudeProjectKey } from "../../src/providers/claude/transcripts.js";
import { dropOwnEnvironment, messagesApi } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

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

const api = messagesApi((body) => {
  requests.push(body);
  return body.includes('"tool_result"') ? { text: "done" } : { tool: "Read", input: { file_path: readFirst } };
});

let base: string;
let sdk: typeof import("../../src/sdk/session.js");

beforeAll(() => api.listen());
afterAll(() => api.close());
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
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
}

/** Send one message to the thread, and wait until the bot says `answer` there. */
async function say(dataDir: string, answer: string | RegExp, sdkSessionId?: string, project?: object): Promise<void> {
  vi.resetModules(); // the data folder is fixed when the modules load
  const { initDb, setChannelConfig } = await import("../../src/db/index.js");
  initDb();
  if (sdkSessionId) setChannelConfig(THREAD, { parentId: CHANNEL, settings: { sdkSessionId } });
  if (project) setChannelConfig(CHANNEL, { settings: { project } });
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

/** The running processes, or undefined where asking for them is refused (a sandbox). */
function processes<T>(open: () => T | null): T | undefined {
  try {
    return open() ?? undefined;
  } catch {
    return undefined;
  }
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

it("in a channel's project it gets the notes of that folder, and can be told from other programs there", async () => {
  const dataDir = path.join(base, "data");
  const site = path.join(base, "disk/site");
  notes(path.dirname(site), "above:disk");
  notes(site, "project");
  notes(path.join(dataDir, "sdk/workspace"), "workspace");
  write(path.join(site, "file.txt"), "text");
  readFirst = realpathSync(path.join(site, "file.txt"));

  surroundings(base, dataDir);
  await say(dataDir, /^done$/, undefined, { dir: site });
  expect(shown()).toEqual(OWN.map((name) => `project/${name}`).sort());

  // As the next boot would see it. Nothing is stopped here, only looked up.
  const { findOrphans, systemProcSource } = await import("../../src/sdk/orphan-sweep.js");
  const { workspaceMark } = await import("../../src/sdk/session-dirs.js");
  const source = processes(systemProcSource);
  if (!source) return;
  const found = (mark?: string) => {
    const plan = findOrphans(source, { workspaceDir: realpathSync.native(sdk.SDK_WORKSPACE_DIR), selfPid: -1, mark });
    return [...plan.sweep, ...plan.kept]; // kept when a bot runs these tests
  };
  expect(found(workspaceMark(sdk.SDK_WORKSPACE_DIR)).map(({ pid }) => source.read(pid)?.cwd)).toContain(realpathSync.native(site));
  expect(found()).toEqual([]);
}, 90_000);

it("in a worktree of the channel's project it gets the notes of that worktree", async () => {
  const dataDir = path.join(base, "data");
  const repo = path.join(base, "disk/app");
  notes(path.dirname(repo), "above:disk");
  notes(repo, "project");
  write(path.join(repo, "file.txt"), "text");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  // Below the folder that is asked about here, so the rules for it apply.
  const root = path.join(dataDir, SESSION, "worktrees/app");
  readFirst = path.join(realpathSync(base), path.relative(base, root), "file.txt");

  surroundings(base, dataDir);
  await say(dataDir, /^done$/, undefined, { dir: repo, worktrees: true });
  expect(shown()).toEqual(expect.arrayContaining(OWN.map((name) => `project/${name}`)));
  expect(shown().join()).not.toContain("above");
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

it.each([
  ["of a thread that shares its channel with others", THREAD, ["session"]],
  ["of a channel that is all its own", CHANNEL, ["channel", "session"]],
])("a context %s gets no notes that others have too, a conversation from before it neither", async (_name, listed, folders) => {
  const dataDir = path.join(base, "data");
  notes(path.join(dataDir, "sdk/workspace"), "workspace");
  notes(path.join(dataDir, "sdk/workspace/sessions", CHANNEL), "channel");
  notes(path.join(dataDir, SESSION), "session");
  const everything = ["channel", "session", "workspace"].flatMap((folder) => OWN.map((name) => `${folder}/${name}`)).sort();
  const wanted = folders.flatMap((folder) => OWN.map((name) => `${folder}/${name}`)).sort();
  expect(await converse(base, dataDir)).toEqual(everything);
  const { getChannelConfig } = await import("../../src/db/index.js");
  const before = getChannelConfig(THREAD)?.settings?.sdkSessionId as string;
  await sdk.stopAllSdkSessions();

  write(path.join(base, "config.json"), JSON.stringify({ contexts: { blue: { places: [`discord:${listed}`] } } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(base, "config.json"));
  for (const conversation of [before, undefined]) {
    requests.length = 0;
    await say(dataDir, /^done$/, conversation);
    expect(shown()).toEqual(wanted);
    expect(requests.join()).toContain("## Kept apart");
    await sdk.stopAllSdkSessions();
    const { setChannelConfig } = await import("../../src/db/index.js");
    setChannelConfig(THREAD, { settings: {} });
  }
}, 120_000);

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
