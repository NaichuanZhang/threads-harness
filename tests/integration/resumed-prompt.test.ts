// What the model is told when a conversation is resumed or forked. The CLI
// records a conversation's system prompt and, by default, sends that record again
// at every resume, whatever the bot passes. So these run the real CLI, started by
// the real session code. Only the Messages API and the Discord channel are
// stand-ins.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { dropOwnEnvironment, messagesApi, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

const CHANNEL = "111111111111111111";
const OTHER_CHANNEL = "555555555555555555";
const THREAD = "222222222222222222";
const FORK = "444444444444444444";

const requests: MessagesRequest[] = [];
/** Has the model use a subagent once, when set. */
let delegate = false;
const api = messagesApi((body) => {
  requests.push(JSON.parse(body));
  if (!delegate) return { text: "done" };
  delegate = false;
  return { tool: "Agent", input: { description: "look", prompt: "the subagent's task", subagent_type: "general-purpose" } };
});

let base: string;
let db: typeof import("../../src/db/index.js");
let sdk: typeof import("../../src/sdk/session.js");

beforeAll(() => api.listen());
afterAll(() => api.close());
beforeEach(async () => {
  requests.length = 0;
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-resumed-")));
  vi.stubEnv("HOME", base);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(base, ".claude")); // homedir() does not follow HOME in a worker thread
  vi.stubEnv("DISCORDCLAW_DATA_DIR", path.join(base, "data"));
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
  vi.resetModules(); // the data folder is fixed when the modules load
  db = await import("../../src/db/index.js");
  db.initDb();
  sdk = await import("../../src/sdk/session.js");
});
afterEach(async () => {
  await sdk.stopAllSdkSessions();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

/** One message to a thread, in a session that starts for it and is closed after it. */
async function visit(id: string, { parentId = CHANNEL, ...more }: { parentId?: string; scheduled?: boolean } = {}): Promise<MessagesRequest[]> {
  const from = requests.length;
  const said: string[] = [];
  sdk.submitToSdkSession(
    { id, parentId, send: async (text) => ({ id: String(said.push(text)), edit: async () => {} }), sendTyping: async () => {} },
    { text: "hello", userId: "333333333333333333", userName: "sam", ...more },
  );
  await vi.waitFor(() => expect(said.join("\n")).toContain("📊"), { timeout: 60_000, interval: 50 });
  await sdk.stopSdkSession(id);
  return requests.slice(from);
}

const system = (request: MessagesRequest) => request.system.map(({ text }) => text).join("\n");
const setPrompt = (systemPrompt: string) => db.setChannelConfig(CHANNEL, { systemPrompt });

it("a changed channel prompt reaches a conversation that is resumed", async () => {
  setPrompt("Answer in French.");
  const [first] = await visit(THREAD);
  expect(system(first)).toContain("Answer in French.");

  setPrompt("Answer in Dutch.");
  const [resumed] = await visit(THREAD);
  expect(JSON.stringify(resumed.messages)).toContain("done"); // the same conversation
  expect(system(resumed)).toContain("Answer in Dutch.");
  expect(system(resumed)).not.toContain("Answer in French.");
}, 90_000);

it("while nothing changed, a resumed conversation starts exactly as before, so it is read from the cache", async () => {
  setPrompt("Answer in French.");
  const [first] = await visit(THREAD);
  const [resumed] = await visit(THREAD);
  expect(resumed.system).toEqual(first.system);
  expect(resumed.tools).toEqual(first.tools);
  expect(resumed.messages[0]).toEqual(first.messages[0]);
}, 90_000);

it("a fork is told that it is one, and where it is", async () => {
  const { claude } = await import("../../src/providers/claude/index.js");
  const { forkSettings } = await import("../../src/sdk/fork.js");
  const { sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
  await visit(THREAD);
  const copy = await claude.fork(sdk.loadSdkSessionId(THREAD)!, sdkSessionDir(THREAD, CHANNEL));
  const origin = { channelId: THREAD, parentId: CHANNEL, midTurn: false };
  db.setChannelConfig(FORK, { parentId: CHANNEL, settings: forkSettings(db.getChannelConfig(THREAD)?.settings, copy, origin) });

  const [forked] = await visit(FORK);
  expect(JSON.stringify(forked.messages)).toContain("done"); // with the conversation so far
  expect(system(forked)).toContain("## This thread is a fork");
  expect(system(forked)).toContain(`wired directly to Discord channel ${FORK}`);
  expect(system(forked)).toContain(sdkSessionDir(FORK, CHANNEL));
}, 90_000);

it.each(["its own folder", "the old channel's project"])("a fork in another channel reads that channel's notes and not the old one's, in %s", async (where) => {
  const { claude } = await import("../../src/providers/claude/index.js");
  const { forkSettings } = await import("../../src/sdk/fork.js");
  const { ownProjectDir } = await import("../../src/sdk/project.js");
  const { sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
  const { withWorkDir } = await import("../../src/sdk/work-dir.js");
  const note = (dir: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "CLAUDE.md"), text);
  };
  note(sdkSessionDir(CHANNEL), "The old channel speaks French.");
  note(sdkSessionDir(OTHER_CHANNEL), "The new channel speaks Dutch.");
  // The folder threads share when nobody names one. It is in the old channel's.
  const project = where === "its own folder" ? undefined : ownProjectDir(CHANNEL);
  if (project) {
    note(project, "The project uses tabs.");
    db.setChannelConfig(THREAD, { parentId: CHANNEL, settings: withWorkDir({}, { dir: project }) });
  }
  const [first] = await visit(THREAD);
  expect(JSON.stringify(first)).toContain("speaks French");

  const copy = await claude.fork(sdk.loadSdkSessionId(THREAD)!, project ?? sdkSessionDir(THREAD, CHANNEL));
  const origin = { channelId: THREAD, parentId: CHANNEL, moved: true, midTurn: false };
  db.setChannelConfig(FORK, { parentId: OTHER_CHANNEL, settings: forkSettings(db.getChannelConfig(THREAD)?.settings, copy, origin) });
  const [forked] = await visit(FORK, { parentId: OTHER_CHANNEL });
  expect(JSON.stringify(forked.messages)).toContain("done");
  expect(JSON.stringify(forked)).not.toContain("speaks French");
  if (project) {
    expect(JSON.stringify(forked)).toContain("uses tabs");
    expect(system(forked)).toContain(path.join(sdkSessionDir(OTHER_CHANNEL), "CLAUDE.md"));
  } else {
    expect(JSON.stringify(forked)).toContain("speaks Dutch");
  }
}, 90_000);

const ttls = (request: MessagesRequest) => [...new Set(JSON.stringify(request).match(/"cache_control":\{[^}]*\}/g))].map((control) => /"ttl":"(\w+)"/.exec(control)?.[1] ?? "5m");

it("a chat is cached for an hour, its subagents for five minutes", async () => {
  delegate = true;
  const sent = await visit(THREAD);
  const isSubagent = (request: MessagesRequest) => JSON.stringify(request.messages[0]).includes("the subagent's task");
  const [chat, subagents] = [sent.filter((request) => !isSubagent(request)), sent.filter(isSubagent)];
  expect(subagents.length).toBeGreaterThan(0);
  expect([...new Set(chat.flatMap(ttls))]).toEqual(["1h"]);
  expect([...new Set(subagents.flatMap(ttls))]).toEqual(["5m"]);
}, 90_000);

it("a scheduled job is cached for five minutes, until somebody goes on with the conversation", async () => {
  expect(ttls((await visit(THREAD, { scheduled: true }))[0])).toEqual(["5m"]);
  expect(ttls((await visit(THREAD))[0])).toEqual(["1h"]);
  // Now a chat, also for a job that posts in it. Another time would write it all to the cache again.
  expect(ttls((await visit(THREAD, { scheduled: true }))[0])).toEqual(["1h"]);
}, 90_000);

it.each([
  ["/cache time:5m", () => db.setConfig("session_cache_ttl", "5m")],
  ["FORCE_PROMPT_CACHING_5M=1", () => vi.stubEnv("FORCE_PROMPT_CACHING_5M", "1")],
])("%s goes back to five minutes", async (_name, choose) => {
  choose();
  expect(ttls((await visit(THREAD))[0])).toEqual(["5m"]);
}, 90_000);
