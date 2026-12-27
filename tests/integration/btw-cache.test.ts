// A side question, asked while the session is at work, with the real CLI. What the
// model is sent has to begin exactly as the session's own request does: only then is
// the conversation read from the cache. And the session must not notice any of it.
// Only the Messages API and the Discord channel are stand-ins.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { dropOwnEnvironment, messagesApi, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

const CHANNEL = "111111111111111111";
const THREAD = "222222222222222222";
const USER = "333333333333333333";

const requests: MessagesRequest[] = [];
const isAside = (request: MessagesRequest) => JSON.stringify(request.messages).includes("<side_question>");
/** Lets the session's agent finish its work. */
let finishWork: () => void;
let work: Promise<void>;

const api = messagesApi(async (body) => {
  const request = JSON.parse(body) as MessagesRequest;
  requests.push(request);
  if (isAside(request)) return { text: "the side answer" };
  if (!JSON.stringify(request.messages).includes("tool_result")) return { tool: "Bash", input: { command: "echo built", description: "Build it" } };
  await work;
  return { text: "the work is done" };
});

let base: string;
let db: typeof import("../../src/db/index.js");
let sdk: typeof import("../../src/sdk/session.js");
let btw: typeof import("../../src/sdk/btw.js");

beforeAll(() => api.listen());
afterAll(() => api.close());
beforeEach(async () => {
  requests.length = 0;
  work = new Promise((resolve) => (finishWork = resolve));
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-btw-")));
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
  btw = await import("../../src/sdk/btw.js");
});
afterEach(async () => {
  finishWork();
  await sdk.stopAllSdkSessions();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

it("is sent exactly what the session is sent, and leaves the session at its work", async () => {
  const said: string[] = [];
  const send = async (message: unknown) => {
    const text = typeof message === "string" ? message : ((message as { content?: string }).content ?? "");
    return { id: `5${String(said.push(text)).padStart(17, "0")}`, edit: async () => {} };
  };
  const target = { id: THREAD, parentId: CHANNEL, send, sendTyping: async () => {} };
  const { sourceHere } = await import("../../src/sdk/btw-source.js");
  const settled = { timeout: 60_000, interval: 50 };

  sdk.submitToSdkSession(target, { text: "build the parser", userId: USER, userName: "sam" });
  await vi.waitFor(() => expect(requests).toHaveLength(2), settled); // its command has run, and it is thinking
  const own = requests[1];

  const source = sourceHere({ channelId: THREAD, parentId: CHANNEL })!;
  const run = btw.newSideRun(target, source, { isBusy: sdk.isSdkSessionBusy });
  run.submit({ text: "which grammar?", userId: USER, userName: "sam" });
  await vi.waitFor(() => expect(said).toContain("the side answer"), settled);

  const aside = requests.find(isAside)!;
  expect(aside.system).toEqual(own.system);
  expect(aside.tools).toEqual(own.tools);
  expect(aside.model).toBe(own.model);
  expect(aside.output_config).toEqual(own.output_config);
  expect(aside.messages[0]).toEqual(own.messages[0]);
  expect(JSON.stringify(aside.messages)).toContain("built"); // up to where the work is
  expect(JSON.stringify(aside.messages.at(-1))).toContain("The original is still working");

  expect(sdk.isSdkSessionBusy(THREAD)).toBe(true);
  finishWork();
  await vi.waitFor(() => expect(said.join("\n")).toContain("the work is done"), settled);
  sdk.submitToSdkSession(target, { text: "and now?", userId: USER, userName: "sam" });
  await vi.waitFor(() => expect(JSON.stringify(requests.at(-1)!.messages)).toContain("and now?"), settled);
  expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("which grammar?");
}, 120_000);
