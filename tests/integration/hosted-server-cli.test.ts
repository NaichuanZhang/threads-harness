// The real CLI on a hosted provider from `modelServers`: its API is below a path, takes
// the key as a bearer token only, and has nothing else of Anthropic's, such as a model
// list or a way to count tokens. Only that API is a stand-in.
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startClaude } from "../../src/providers/claude/session.js";
import type { AgentEvent } from "../../src/providers/types.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { getModelServer } from "../../src/shared/local-model.js";
import { dropOwnEnvironment, messagesApi, type MessagesRequest } from "../helpers/messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

const requests: MessagesRequest[] = [];
const isToolResult = ({ messages }: MessagesRequest) => JSON.stringify(messages.at(-1)).includes("tool_result");
const api = messagesApi(
  (body) => {
    const request = JSON.parse(body) as MessagesRequest;
    requests.push(request);
    return isToolResult(request) ? { text: "The tool said hello." } : { tool: "Bash", input: { command: "echo hello", description: "Say hello" } };
  },
  undefined,
  { path: "/v2/ai/anthropic", token: "host-key" },
);
let home: string;

beforeAll(async () => {
  await api.listen();
  home = realpathSync(mkdtempSync(join(tmpdir(), "harness-hosted-cli-")));
  const host = {
    baseUrl: `${api.url()}/v2/ai/anthropic`, model: "org/Flash", apiKey: "${HOST_KEY}", contextTokens: 1_000_000,
    models: { pro: { model: "org/Pro-5.3", contextTokens: 256_000 } },
  };
  writeFileSync(join(home, "config.json"), JSON.stringify({ modelServers: { host } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", join(home, "config.json"));
  vi.stubEnv("HOST_KEY", "host-key");
  vi.stubEnv("HOME", home);
  // The bot's own connection, which this one must not use.
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "cloud-key");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
  resetAppConfigCache();
});
afterAll(() => {
  api.close();
  vi.unstubAllEnvs();
  resetAppConfigCache();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
});

it("works there, tools included, with the model that was chosen", async () => {
  const abort = new AbortController();
  const local = getModelServer("host/pro");
  const session = startClaude({
    messages: (async function* () {
      yield { id: randomUUID(), text: "go" };
      await new Promise((resolve) => abort.signal.addEventListener("abort", resolve));
    })(),
    cwd: home, workspace: home, abort, model: local.model, instructions: "Be brief.", tools: {}, tuning: {}, local,
  });
  const seen: AgentEvent[] = [];
  for await (const event of session) {
    seen.push(event);
    if (event.type === "answered") break;
  }
  abort.abort();
  expect(JSON.stringify(seen)).toContain("The tool said hello.");
  expect(new Set(requests.map(({ model }) => model))).toEqual(new Set(["org/Pro-5.3"]));
  expect(requests[0]!.tools.map(({ name }) => name)).toContain("Bash");
}, 60_000);
