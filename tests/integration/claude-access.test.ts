import { afterEach, describe, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => {
  // Read once, when session.ts loads.
  process.env.SDK_TURN_MAX_COST_USD = "0.10";
  return { query: vi.fn() };
});
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({ ...(await original<object>()), query }));

import { runGuestTurn } from "../../src/guest/turn.js";
import { askClaude } from "../../src/providers/claude/ask.js";
import { claudeAuth, claudeStatus, claudeTuningDefault } from "../../src/providers/claude/auth.js";
import { claude } from "../../src/providers/claude/index.js";
import { codex } from "../../src/providers/codex/index.js";
import type { AgentProvider, AgentSession, ProviderAuth, Question } from "../../src/providers/types.js";
import { formatPlanUsage, rememberPlanUsage } from "../../src/sdk/plan-usage.js";
import { SdkSession } from "../../src/sdk/session.js";
import { accessWarnings, isUserAllowed } from "../../src/shared/access.js";
import { parseAppConfig } from "../../src/shared/config.js";
import { relayTo } from "../helpers/relay.js";

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
const PROXY = "http://localhost:4567";
const NEEDS = "Claude needs an API key, a proxy with its token, or a cloud account.";
const config = parseAppConfig({ discord: { operatorUserId: OPERATOR, allowedUserIds: [FRIEND] } }, {});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  query.mockReset();
});

describe("what Claude runs on", () => {
  it.each<[string, Record<string, string>, ProviderAuth]>([
    ["an API key", { ANTHROPIC_API_KEY: "k" }, "api"],
    ["a key for sessions only", { SDK_ANTHROPIC_API_KEY: "k" }, "api"],
    ["a proxy with its token", { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: "t" }, "api"],
    // The CLI refuses to start a turn then, or sends the login saved on the machine to the proxy.
    ["a proxy without a token", { ANTHROPIC_BASE_URL: PROXY }, "none"],
    ["a cloud account", { CLAUDE_CODE_USE_BEDROCK: "1" }, "cloud"],
    ["a cloud account next to a key, which the CLI then ignores", { CLAUDE_CODE_USE_VERTEX: "true", ANTHROPIC_API_KEY: "k" }, "cloud"],
    ["a cloud account that is switched off", { CLAUDE_CODE_USE_BEDROCK: "0" }, "none"],
    // Not a cloud account: it uses the proxy's address and token.
    ["the gateway switch by itself", { CLAUDE_CODE_USE_GATEWAY: "1" }, "none"],
    ["nothing", {}, "none"],
  ])("%s", (_name, env, expected) => {
    expect(claudeAuth(env)).toBe(expected);
  });

  it("is said in words, with what to do only when there is nothing", () => {
    const secret = "fake-secret";
    expect(claudeStatus({ ANTHROPIC_API_KEY: secret })).toEqual({ summary: "API key or proxy", warnings: [] });
    expect(claudeStatus({ CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_API_KEY: secret })).toEqual({ summary: "cloud account", warnings: [] });
    expect(claudeStatus({})).toEqual({
      summary: "no API key, proxy or cloud account",
      warnings: [],
      missing: expect.stringContaining(NEEDS),
    });
  });

  it("does not change how long the cache lasts, only ENABLE_PROMPT_CACHING_1H does", () => {
    const ttl = (env: Record<string, string>) => claudeTuningDefault("cache", env).value;
    expect(ttl({ ANTHROPIC_API_KEY: "k" })).toBe("5m");
    expect(ttl({})).toBe("5m");
    expect(ttl({ ENABLE_PROMPT_CACHING_1H: "1" })).toBe("1h");
    expect(ttl({ ENABLE_PROMPT_CACHING_1H: "0" })).toBe("5m");
  });
});

describe("who the bot answers", () => {
  const providers = (...auths: ProviderAuth[]) => auths.map((auth) => ({ auth: () => auth }));

  it("is only the operator with nothing set up, or on one person's subscription", () => {
    for (const auth of ["none", "plan"] as const) {
      expect(isUserAllowed(OPERATOR, config, providers(auth))).toBe(true);
      expect(isUserAllowed(FRIEND, config, providers(auth))).toBe(false);
    }
    for (const auth of ["api", "cloud"] as const) expect(isUserAllowed(FRIEND, config, providers(auth))).toBe(true);
    expect(isUserAllowed(FRIEND, config, providers("none", "api"))).toBe(true);
  });

  it("follows what the bot itself runs on", () => {
    expect(isUserAllowed(FRIEND, config)).toBe(false);
    vi.stubEnv("ANTHROPIC_API_KEY", "k");
    expect(isUserAllowed(FRIEND, config)).toBe(true);
  });

  it("is said at the start", () => {
    expect(accessWarnings(config, providers("none")).join("\n")).toMatch(/only the operator.*1 other allowed user\(s\) are ignored/);
    expect(accessWarnings(parseAppConfig({}, {}), providers("none")).join("\n")).toContain("operatorUserId is not set");
    expect(accessWarnings(config, providers("api"))).toEqual([]);
  });

  it("is no guest without a key or a proxy's token: a cloud account does not do", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    const input = { thread: { tools: [] }, messages: [], operatorPrompt: "p", model: "m", context: {} };
    await expect(runGuestTurn(input as never)).rejects.toThrow("Guest threads need");
  });
});

/** What a thread gets to see of these messages from the CLI. */
async function shown(id: string, ...messages: object[]): Promise<string> {
  const sent: string[] = [];
  const relay = relayTo(new SdkSession({ id, send: async (text) => void sent.push(text) }));
  for (const message of messages) await relay(message);
  await relay({ type: "result", is_error: true, result: "the end" });
  await vi.waitFor(() => expect(sent.join("\n")).toContain("the end"));
  return sent.join("\n");
}

/** The CLI reports a refused request as a reply and as the turn's error. */
const refused = (text: string) => [
  { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text }] } },
  { type: "result", is_error: true, result: text },
];

describe("a turn that Claude's CLI could not sign in for", () => {
  const LOGIN = "Not logged in · Please run /login";

  it("says once what is missing, instead of a command the bot does not have", async () => {
    const text = await shown("100000000000000031", ...refused(LOGIN));
    expect(text.split(NEEDS)).toHaveLength(2);
    expect(text).not.toContain("/login");
  });

  it("says so when the token that is set was refused", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "t");
    const text = await shown("100000000000000032", ...refused(LOGIN));
    expect(text).toContain("The key or token for Claude was refused.");
    expect(text).not.toMatch(/\/login|needs an API key/);
  });

  it("leaves other errors and replies as they are, and shows an error once", async () => {
    const error = "Invalid API key · Fix external API key";
    const reply = { type: "assistant", message: { content: [{ type: "text", text: "Please run /login in that app" }] } };
    const text = await shown("100000000000000033", reply, ...refused(error));
    expect(text).toContain("Please run /login in that app");
    expect(text.split(error)).toHaveLength(2);
  });
});

describe("the footer of a turn that costs more than the soft cap", () => {
  async function footer(provider: AgentProvider, auth: ProviderAuth, id: string) {
    vi.spyOn(provider, "auth").mockReturnValue(auth);
    vi.spyOn(provider, "start").mockReturnValue({} as AgentSession);
    const sent: string[] = [];
    const session = new SdkSession({ id, send: async (text) => void sent.push(text) });
    const inside = session as unknown as { provider: AgentProvider; startAgent(resume?: string): void };
    inside.provider = provider;
    inside.startAgent();
    await relayTo(session)({
      type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.5,
      usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {},
    });
    await vi.waitFor(() => expect(sent.join("\n")).toContain("📊"));
    return sent.join("\n");
  }

  it.each(["api", "cloud", "none"] as const)("shows the price on %s", async (auth) => {
    const text = await footer(claude, auth, `10000000000000004${auth.length}`);
    expect(text).toContain("· $0.5000");
    expect(text).toContain("over the $0.10 soft cap");
  });

  it("shows what is used of a plan, and no price", async () => {
    rememberPlanUsage("codex", { windows: [{ label: "5h", percent: 42 }, { label: "week", percent: 18 }], extra: false });
    const text = await footer(codex, "plan", "100000000000000049");
    expect(text).toContain("· plan 5h 42%, week 18%");
    expect(text).not.toContain("$");
  });

  it("says when paid credits are used, and nothing it was not told", () => {
    expect(formatPlanUsage({ windows: [], extra: true })).toBe("plan, using paid credits");
    expect(formatPlanUsage(undefined)).toBe("plan");
  });
});

describe("a small question to Claude", () => {
  const question: Question = {
    model: "m",
    system: "s",
    prompt: "p",
    answer: { name: "title", description: "d", schema: { type: "object" } },
    maxTokens: 10,
    timeoutMs: 1000,
    maxRetries: 0,
  };
  const answering = (result: object) =>
    query.mockImplementation(async function* () {
      yield { type: "system", subtype: "init" };
      yield { type: "result", ...result };
    });

  // Only the CLI knows how to sign in to a cloud provider.
  it("goes through the CLI on a cloud account, with no tools, project files or saved transcript", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    answering({ subtype: "success", is_error: false, structured_output: { title: "Hi" } });
    await expect(askClaude(question)).resolves.toEqual({ title: "Hi" });
    expect(query.mock.calls[0][0].options).toMatchObject({ tools: [], settingSources: [], persistSession: false, model: "m" });
  });

  it("fails on an error and on an answer without the shape", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    answering({ subtype: "success", is_error: true, result: "no such model" });
    await expect(askClaude(question)).rejects.toThrow("no such model");
    answering({ subtype: "error_max_turns", is_error: true, errors: [] });
    await expect(askClaude(question)).rejects.toThrow("error_max_turns");
  });

  it("does not go through the CLI with nothing set up: that would use somebody's own login", async () => {
    await expect(askClaude(question)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
});
