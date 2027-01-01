// A model is tried out with the real CLI: what it is asked, what counts as an answer, and
// what people read when there is none. Only the Messages API is a stand-in.
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claude } from "../../src/providers/claude/index.js";
import { candidatesFor, firstFailure, forgetWorking, noteWorking, type Candidate } from "../../src/sdk/try-model.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { getModelServer } from "../../src/shared/local-model.js";
import { dropOwnEnvironment, messagesApi, type Answer, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

type Request = MessagesRequest & { thinking?: { type: string; budget_tokens?: number } };
let requests: Request[] = [];
let answer: (request: Request) => Answer;
const api = messagesApi((body) => {
  const request = JSON.parse(body) as Request;
  requests.push(request);
  return answer(request);
}, (model) => model !== "claude-none-9");
let home: string;
beforeAll(async () => {
  await api.listen();
  home = realpathSync(mkdtempSync(join(tmpdir(), "harness-try-")));
  const host = { baseUrl: api.url(), model: "org/Flash", apiKey: "server-key-12345", contextTokens: 200_000, efforts: ["low", "high"], thinkingTokens: 4_000 };
  writeFileSync(join(home, "config.json"), JSON.stringify({ modelServers: { host } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", join(home, "config.json"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  resetAppConfigCache();
});
beforeEach(() => {
  requests = [];
  answer = () => ({ text: "OK" });
  forgetWorking();
});
afterAll(() => {
  api.close();
  vi.unstubAllEnvs();
  resetAppConfigCache();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

const own = (more: Partial<Candidate> = {}): Candidate => ({ provider: claude, model: "claude-opus-5-5", effort: "max", ...more });
const onServer = (more: Partial<Candidate> = {}): Candidate => ({ provider: claude, server: "host", effort: "max", ...more });

describe("what is asked", () => {
  it("is one short question, with the model and the effort that a conversation would get", async () => {
    expect(await firstFailure([own()])).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "claude-opus-5-5", output_config: { effort: "max" } });
    // Some models take no tools at all, so there is one. The notes and the big prompt stay out.
    expect(requests[0]!.tools.map(({ name }) => name)).toContain("Read");
    expect(requests[0]!.tools.length).toBeLessThan(3);
    expect(JSON.stringify(requests[0]).length).toBeLessThan(20_000);
    const records = join(home, ".claude", "projects");
    expect(existsSync(records) ? readdirSync(records, { recursive: true }).filter((file) => String(file).endsWith(".jsonl")) : []).toEqual([]);
  }, 60_000);

  it("is what a model server gets too: its level, and its thinking", async () => {
    expect(await firstFailure([onServer()])).toBeUndefined();
    expect(requests[0]).toMatchObject({ model: "org/Flash", output_config: { effort: "high" }, thinking: { type: "enabled", budget_tokens: 4_000 } });
  }, 60_000);

  it("is not asked again while it is known to work, also from a conversation", async () => {
    await firstFailure([own()]);
    expect(await firstFailure([own(), own()])).toBeUndefined();
    noteWorking({ provider: claude, local: getModelServer("host"), model: "org/Flash", effort: "high" });
    expect(await firstFailure([onServer()])).toBeUndefined();
    expect(requests).toHaveLength(1);
    await firstFailure([own({ effort: "low" })]);
    expect(requests).toHaveLength(2);
  }, 60_000);

  it("is asked once when two want to know at the same time", async () => {
    await Promise.all([firstFailure([own()]), firstFailure([own()])]);
    expect(requests).toHaveLength(1);
  }, 60_000);
});

describe("what is no OK", () => {
  it("is a refusal of the effort, in words that help", async () => {
    answer = () => ({ refuse: 400, message: "reasoning_effort 'high' is not supported for org/Flash" });
    expect(await firstFailure([onServer()])).toEqual({
      label: "**org/Flash · host** with high effort", canPass: false,
      reason: expect.stringMatching(/not supported for org\/Flash.*List the levels it takes as `efforts` of `host`/s),
    });
  }, 60_000);

  it("is a model that is not there", async () => {
    answer = () => ({ refuse: 404, message: "model: claude-none-9" });
    expect(await firstFailure([own({ model: "claude-none-9" })])).toMatchObject({ reason: expect.stringContaining("claude-none-9"), canPass: false });
  }, 60_000);

  it("is a refused key, at once, and nobody gets to read it", async () => {
    answer = () => ({ refuse: 401, message: "bad key server-key-12345" });
    const started = Date.now();
    const failure = await firstFailure([onServer()]);
    expect(failure!.reason).toContain("refused the key");
    expect(failure!.reason).not.toContain("server-key-12345");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it("is another answer, and none", async () => {
    answer = () => ({ text: "Your quota is used up, please upgrade." });
    expect((await firstFailure([own()]))!.reason).toBe("It was asked for an OK and answered: “Your quota is used up, please upgrade.”");
    answer = () => ({ text: " " });
    expect((await firstFailure([own()]))!.reason).toContain("answered nothing");
    // A failure is not remembered.
    answer = () => ({ text: "ok." });
    expect(await firstFailure([own()])).toBeUndefined();
  }, 60_000);

  it("is silence, with what went wrong last", async () => {
    answer = () => ({ refuse: 529 });
    expect(await firstFailure([own()], 4_000)).toMatchObject({ canPass: true, reason: expect.stringMatching(/no answer within 4 seconds\. The last problem: 529 overloaded/) });
  }, 60_000);

  it("is a server that the config does not have, without asking anybody", async () => {
    expect(await firstFailure([onServer({ server: "gone" })])).toMatchObject({ reason: expect.stringContaining("not in `modelServers`"), canPass: false });
    expect(requests).toEqual([]);
  });
});

it("tries out each model that the router could pick", () => {
  expect(candidatesFor({ provider: claude, pinned: "claude-haiku-5-5" }, "low")).toEqual([{ provider: claude, model: "claude-haiku-5-5", effort: "low" }]);
});
