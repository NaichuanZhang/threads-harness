// What the real CLI asks a model server for: how hard to think, and whether to think at
// all. Only the Messages API is a stand-in. No document says which of its settings wins.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startClaude } from "../../src/providers/claude/session.js";
import type { AgentSession, StartOptions } from "../../src/providers/types.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { getModelServer } from "../../src/shared/local-model.js";
import { dropOwnEnvironment, messagesApi, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

type Request = MessagesRequest & { max_tokens: number; thinking?: { type: string; budget_tokens?: number } };
let requests: Request[] = [];
const isSummary = ({ messages }: MessagesRequest) => /detailed summary/i.test(JSON.stringify(messages.at(-1)));
const isSubagent = ({ messages }: MessagesRequest) => JSON.stringify(messages[0]).includes("SUBTASK");
const SUBAGENT = { tool: "Agent", input: { description: "say hi", prompt: "SUBTASK say hi", subagent_type: "general-purpose", run_in_background: false } };
const COMMAND = { tool: "Bash", input: { command: "true", description: "Do nothing" } };
/** What the model still wants to do. */
let plan: Array<typeof SUBAGENT | typeof COMMAND> = [];
/** The size it says the conversation has, so that the CLI summarises it. */
let tokens = 10;
const api = messagesApi((body) => {
  const request = JSON.parse(body) as Request;
  requests.push(request);
  if (isSummary(request)) return { text: "<summary>We began.</summary>", tokens: 1_000 };
  const next = isSubagent(request) ? undefined : plan.shift();
  return { ...(next ?? { text: "done" }), tokens };
});
let home: string;

beforeAll(async () => {
  await api.listen();
  home = realpathSync(mkdtempSync(join(tmpdir(), "harness-effort-cli-")));
  const model = { model: "org/Flash" };
  const host = {
    baseUrl: api.url(), ...model, contextTokens: 200_000,
    models: {
      levels: { ...model, efforts: ["low", "high", "max"] }, ends: { ...model, efforts: ["low", "max"] }, none: { ...model, efforts: [] },
      thinks: { ...model, thinkingTokens: 4_000 }, opus: { model: "anthropic/claude-opus-5-5" },
    },
  };
  writeFileSync(join(home, "config.json"), JSON.stringify({ modelServers: { host } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", join(home, "config.json"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
  // The bot's own, for its main connection.
  vi.stubEnv("CLAUDE_CODE_EFFORT_LEVEL", "xhigh");
  vi.stubEnv("CLAUDE_CODE_EXTRA_BODY", '{"from":"the bot"}');
  resetAppConfigCache();
});
beforeEach(() => {
  requests = [];
  plan = [SUBAGENT];
  tokens = 10;
});
afterAll(() => {
  api.close();
  vi.unstubAllEnvs();
  resetAppConfigCache();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

/** What a project has from when another model worked there. */
const LEFT_BEHIND = { effortLevel: "low" };

/** One message after another, each once the one before is answered. `between` runs before the second. */
async function talk(server: string, tuning: StartOptions["tuning"] = {}, between?: (session: AgentSession) => Promise<unknown>, settings: object = LEFT_BEHIND): Promise<void> {
  const cwd = join(home, randomUUID());
  mkdirSync(join(cwd, ".claude", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(settings));
  writeFileSync(join(cwd, ".claude", "agents", "careful.md"), "---\nname: careful\ndescription: Looks twice\neffort: medium\n---\nLook twice.");
  const abort = new AbortController();
  const local = getModelServer(server);
  let answered = () => {};
  const session = startClaude({
    messages: (async function* () {
      const first = new Promise<void>((resolve) => void (answered = resolve));
      yield { id: randomUUID(), text: "go" };
      if (!between) return;
      await first;
      await between(session);
      yield { id: randomUUID(), text: "and on" };
      await new Promise((resolve) => abort.signal.addEventListener("abort", resolve));
    })(),
    cwd, workspace: home, abort, model: local.model, instructions: "Be brief.", tools: {}, tuning, local,
  });
  let turns = between ? 2 : 1;
  for await (const event of session) {
    if (event.type !== "answered") continue;
    answered();
    if (--turns === 0) break;
  }
  abort.abort();
}

const efforts = () => [...new Set(requests.map(({ output_config }) => output_config?.effort))];

it("does not go by the settings file of a project, but by what the CLI does for the model", async () => {
  await talk("host");
  expect(requests.some(isSubagent)).toBe(true);
  expect(efforts()).toEqual(["high"]);
  expect(JSON.stringify(requests)).not.toContain("the bot");
  requests = [];
  await talk("host/opus");
  expect(efforts()).toEqual(["medium"]);
}, 60_000);

it("sends nothing but a level that the model takes, whatever the project says", async () => {
  plan = [{ ...SUBAGENT, input: { ...SUBAGENT.input, subagent_type: "careful" } }];
  const env = { CLAUDE_CODE_EFFORT_LEVEL: "xhigh", CLAUDE_CODE_EXTRA_BODY: '{"from":"elsewhere-5"}' };
  await talk("host/levels", {}, undefined, { ...LEFT_BEHIND, env });
  expect(requests.some(isSubagent)).toBe(true);
  expect(efforts()).toEqual(["high"]);
  expect(JSON.stringify(requests)).not.toContain("elsewhere-5");
}, 60_000);

it("goes by the level that was chosen, and by a new one while it runs", async () => {
  await talk("host/levels", { effort: "max" }, async (session) => {
    expect(efforts()).toEqual(["max"]);
    requests = [];
    await session.retune({ effort: "low" });
  });
  expect(efforts()).toEqual(["low"]);
}, 60_000);

it("goes back to the usual level when the chosen one is taken away", async () => {
  await talk("host/ends", { effort: "max" }, async (session) => {
    requests = [];
    await session.retune({});
  });
  expect(efforts()).toEqual(["low"]); // the nearest to `high`
}, 60_000);

it("keeps the level when something else is changed while it runs", async () => {
  await talk("host/levels", { effort: "max" }, async (session) => {
    requests = [];
    await session.retune({ effort: "max", compactAt: 50 });
  });
  expect(efforts()).toEqual(["max"]);
}, 60_000);

it("says no level to a model that takes none", async () => {
  await talk("host/none", {}, undefined, { ...LEFT_BEHIND, env: { CLAUDE_CODE_EFFORT_LEVEL: "max" } });
  expect(requests.length).toBeGreaterThan(1);
  expect(efforts()).toEqual([undefined]);
}, 60_000);

it("asks for thinking in every request, with room for it in the reply", async () => {
  plan = [SUBAGENT, COMMAND, COMMAND]; // it does not summarise what is shorter
  await talk("host/thinks", { compactAt: 50 }, async () => {
    plan = [COMMAND, COMMAND];
    tokens = 150_000;
  });
  expect(requests.some(isSubagent)).toBe(true);
  expect(requests.some(isSummary)).toBe(true);
  for (const { thinking, max_tokens } of requests) {
    expect(thinking).toEqual({ type: "enabled", budget_tokens: 4_000 });
    expect(max_tokens).toBeGreaterThan(4_000);
  }
}, 60_000);
