// A model is tried out with the real CLI: what it is asked, what counts as an answer, and
// what people read when there is none. Only the Messages API is a stand-in.
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claude } from "../../src/providers/claude/index.js";
import { candidatesFor, canPass, firstFailure, forgetWorking, noteFailing, type Candidate } from "../../src/sdk/try-model.js";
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
  writeFileSync(join(home, "config.json"), JSON.stringify({ modelServers: { host, off: { baseUrl: "http://127.0.0.1:9", model: "org/Off" } } }));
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

  it("is not asked again for a while, unless a conversation had an error with that model", async () => {
    await firstFailure([own(), onServer()]);
    expect(await firstFailure([own(), own(), onServer()])).toBeUndefined();
    expect(requests).toHaveLength(2);
    await firstFailure([own({ effort: "low" })]);
    expect(requests).toHaveLength(3);
    noteFailing({ provider: claude, local: getModelServer("host"), model: "org/Flash" });
    await firstFailure([own(), onServer()]);
    expect(requests.slice(3).map(({ model }) => model)).toEqual(["org/Flash"]);
    noteFailing({ provider: claude, model: "claude-opus-5-5" });
    await firstFailure([own(), own({ effort: "low" })]);
    expect(requests).toHaveLength(6);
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

  it("hides the key before it cuts a long answer, or its beginning would stay", async () => {
    answer = () => ({ text: `${"x".repeat(185)} bad key server-key-12345 for this` });
    const { reason } = (await firstFailure([onServer()]))!;
    expect(reason).toContain("xxx bad key");
    expect(reason).not.toContain("server-");
  }, 60_000);

  it("is a server that is switched off, which takes less time than one that says nothing", async () => {
    const failure = await firstFailure([onServer({ server: "off" })], 24_000);
    expect(failure).toMatchObject({ canPass: true, reason: expect.stringMatching(/^There was no connection for \d+ seconds\.$/) });
  }, 60_000);

  it("is not a server that only comes up now, and then needs its time", async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const offline = { type: "retrying", problem: "no connection", isUnreachable: true };
    const agent = (...events: (object | number)[]) => {
      const start = async function* () {
        for (const event of events) typeof event === "number" ? await wait(event) : yield event;
      };
      return firstFailure([{ provider: { ...claude, start } as never, model: "claude-opus-5-5" }], 900);
    };
    expect(await agent(offline, 500, { type: "text", text: "OK" }, { type: "turn-end" })).toBeUndefined();
    forgetWorking();
    expect((await agent(offline, 400, offline, 200, { type: "text", text: "OK" }))!.reason).toContain("There was no connection for");
    expect((await agent(offline, 400, { type: "retrying", problem: "529" }, offline, 800))!.reason).toContain("no answer within");
  });

  it("is silence, with what went wrong last", async () => {
    answer = () => ({ refuse: 529 });
    expect(await firstFailure([own()], 4_000)).toMatchObject({ canPass: true, reason: expect.stringMatching(/no answer within 4 seconds\. The last problem: 529 overloaded/) });
  }, 60_000);

  it("is a server that the config does not have, without asking anybody", async () => {
    expect(await firstFailure([onServer({ server: "gone" })])).toMatchObject({ reason: expect.stringContaining("not in `modelServers`"), canPass: false });
    expect(requests).toEqual([]);
  });
});

it.each([
  ["Selected model is at capacity. Please try a different model.", true],
  ["We're currently experiencing high demand, which may cause temporary errors.", true],
  ["You've hit your usage limit. Try again at 5pm.", true],
  ["Connection failed: error sending request", true],
  ["Unable to connect to API (ConnectionRefused)", true],
  ["Claude Code process exited with code 143", true],
  ["API Error: 529 overloaded", true],
  ["API Error: 400 reasoning_effort 'max' is not supported", false],
  ["API Error: 404 model: claude-none-9", false],
  ["API Error: 400 max_tokens must be at most 512, or try again later with 503", false],
  ["It costs 5000 tokens", false],
])("knows what goes away by itself: %s (%s)", (reason, passes) => {
  expect(canPass(reason)).toBe(passes);
});

it("tries out each model that the router could pick", () => {
  expect(candidatesFor({ provider: claude, pinned: "claude-haiku-5-5" }, "low")).toEqual([{ provider: claude, model: "claude-haiku-5-5", effort: "low" }]);
});
