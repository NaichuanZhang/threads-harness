import { afterEach, describe, expect, it, vi } from "vitest";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

// Read once, when session.ts loads.
vi.hoisted(() => void (process.env.SDK_TURN_MAX_COST_USD = "0.10"));

import { runGuestTurn } from "../../src/guest/turn.js";
import { claudeAuth, claudeStatus, claudeTuningDefault, hasDirectApi } from "../../src/providers/claude/auth.js";
import { askClaudeCli, listClaudeCliModels } from "../../src/providers/claude/cli.js";
import { buildClaudeEnv } from "../../src/providers/claude/env.js";
import { claudeEvents } from "../../src/providers/claude/events.js";
import { claude } from "../../src/providers/claude/index.js";
import { buildLocalModelEnv } from "../../src/providers/claude/local.js";
import type { AgentSession, ProviderAuth, Question } from "../../src/providers/types.js";
import { formatPlanUsage } from "../../src/sdk/plan-usage.js";
import { SdkSession } from "../../src/sdk/session.js";
import { accessWarnings, isUserAllowed } from "../../src/shared/access.js";
import { parseAppConfig } from "../../src/shared/config.js";
import { relayTo } from "../helpers/relay.js";

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
const TOKEN = "plan-token-for-tests";
const config = parseAppConfig({ discord: { operatorUserId: OPERATOR, allowedUserIds: [FRIEND] } }, {});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("how the bot signs in to Claude", () => {
  it.each([
    ["a plan token", { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "plan"],
    ["nothing at all", {}, "none"],
    ["an API key", { ANTHROPIC_API_KEY: "k" }, "api"],
    ["a key left next to a plan token, which the CLI prefers", { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "api"],
    ["a key for sessions only", { SDK_ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "api"],
    ["a proxy without a token", { ANTHROPIC_BASE_URL: "http://localhost:4000" }, "api"],
    ["Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "cloud"],
    ["Bedrock switched off", { CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "plan"],
  ])("%s", (_name, env, expected) => {
    expect(claudeAuth(env)).toBe(expected);
  });

  it("gives the plan token to Anthropic only", () => {
    const source = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN };
    expect(buildClaudeEnv({ source }).CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(buildClaudeEnv({ source, overrides: buildLocalModelEnv() })).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(buildClaudeEnv({ source: { ...source, SDK_ANTHROPIC_BASE_URL: "https://proxy.example" } })).not.toHaveProperty(
      "CLAUDE_CODE_OAUTH_TOKEN",
    );
  });

  it("decides how long the cache lasts while nothing is set", () => {
    const ttl = (env: Record<string, string>) => claudeTuningDefault("cache", env).value;
    expect(ttl({ ANTHROPIC_API_KEY: "k" })).toBe("5m");
    expect(ttl({ ANTHROPIC_API_KEY: "k", ENABLE_PROMPT_CACHING_1H: "1" })).toBe("1h");
    expect(ttl({ ANTHROPIC_API_KEY: "k", ENABLE_PROMPT_CACHING_1H: "0" })).toBe("5m");
    expect(ttl({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN })).toBe("1h");
    expect(ttl({})).toBe("5m");
  });

  it.each([
    ["ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: "k" }],
    ["ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL", { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_AUTH_TOKEN: "k" }],
    ["SDK_ANTHROPIC_API_KEY, ANTHROPIC_API_KEY", { SDK_ANTHROPIC_API_KEY: "k", ANTHROPIC_API_KEY: "k" }],
    ["SDK_ANTHROPIC_BASE_URL", { SDK_ANTHROPIC_BASE_URL: "http://localhost:4000" }],
    ["CLAUDE_CODE_USE_BEDROCK", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "0" }],
  ])("names what to remove to use the plan: %s", (names, env) => {
    const [warning] = claudeStatus({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ...env }).warnings;
    expect(warning).toContain(`CLAUDE_CODE_OAUTH_TOKEN is set but not used. This comes first and is billed separately: ${names}.`);
    expect(warning).toMatch(/stop the bot and start it again.*start\.sh.*systemctl restart discordclaw.*\/restart can keep/);
  });

  it("says which credential wins, without printing it", () => {
    const both = claudeStatus({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: "k-secret" });
    expect(both.warnings).toHaveLength(1);
    expect(JSON.stringify([both, claudeStatus({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN })])).not.toMatch(/plan-token|k-secret/);
    expect(claudeStatus({ ANTHROPIC_API_KEY: "k" }).warnings).toEqual([]);
  });
});

describe("who a sign-in serves", () => {
  const providers = (...auths: ProviderAuth[]) => auths.map((auth) => ({ auth: () => auth }));

  it("is only the operator on a subscription, or with nothing set up", () => {
    for (const auth of ["plan", "none"] as const) {
      expect(isUserAllowed(OPERATOR, config, providers(auth))).toBe(true);
      expect(isUserAllowed(FRIEND, config, providers(auth))).toBe(false);
    }
    for (const auth of ["api", "cloud"] as const) expect(isUserAllowed(FRIEND, config, providers(auth))).toBe(true);
    expect(isUserAllowed(FRIEND, config, providers("plan", "api"))).toBe(true);
  });

  it("is said at boot", () => {
    expect(accessWarnings(config, providers("plan")).join("\n")).toContain("1 other allowed user(s) are ignored");
    expect(accessWarnings(parseAppConfig({}, {}), providers("plan")).join("\n")).toContain("operatorUserId is not set");
    expect(accessWarnings(config, providers("api"))).toEqual([]);
  });

  it("refuses to answer guests on a plan", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", TOKEN);
    expect(hasDirectApi()).toBe(false);
    const input = { thread: { tools: [] }, messages: [], operatorPrompt: "p", model: "m", context: {} };
    await expect(runGuestTurn(input as never)).rejects.toThrow("Guest threads need");
  });
});

describe("plan usage", () => {
  const shown = (rate_limit_info: unknown) => {
    const [event] = claudeEvents({ type: "rate_limit_event", rate_limit_info } as SDKMessage);
    return event.type === "plan-usage" ? formatPlanUsage(event.usage) : event.type;
  };

  it("shows both limits, and says when paid credits are used", () => {
    const unifiedWindows = { five_hour: { utilization: 0.42 }, seven_day: { utilization: 0.184 }, other: { utilization: 1 } };
    expect(shown({ status: "allowed", isUsingOverage: false, unifiedWindows })).toBe("plan 5h 42%, week 18%");
    expect(shown({ isUsingOverage: true })).toBe("plan, using paid credits");
  });

  it("reads the single documented limit when the full list is missing", () => {
    expect(shown({ rateLimitType: "seven_day", utilization: 0.9 })).toBe("plan week 90%");
    expect(shown({ status: "allowed" })).toBe("plan");
    expect(shown("garbage")).toBe("activity");
  });

  it("says once that the plan is used up", async () => {
    const sent: string[] = [];
    const relay = relayTo(new SdkSession({ id: "100000000000000031", send: async (text) => void sent.push(text) }));
    const limit = "You've hit your 5-hour limit";
    await relay({ type: "assistant", message: { content: [{ type: "text", text: limit }] } });
    await relay({ type: "result", is_error: true, result: limit });
    await relay({ type: "result", is_error: true, result: "something else" });
    await vi.waitFor(() => expect(sent.join("\n")).toContain("something else"));
    expect(sent.join("\n").split(limit)).toHaveLength(2);
  });
});

describe("the footer of a turn that costs more than the soft cap", () => {
  async function footer(env: Record<string, string>, id: string) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(claude, "start").mockReturnValue({} as AgentSession);
    const sent: string[] = [];
    const session = new SdkSession({ id, send: async (text) => void sent.push(text) });
    (session as unknown as { startAgent(resume?: string): void }).startAgent();
    await relayTo(session)({
      type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.5,
      usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {},
    });
    await vi.waitFor(() => expect(sent.join("\n")).toContain("📊"));
    return sent.join("\n");
  }

  it("shows the plan and no cost warning on a plan token", async () => {
    const text = await footer({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, "100000000000000032");
    expect(text).toContain("· plan");
    expect(text).not.toContain("$");
  });

  it("shows the price with nothing set: a login saved by the CLI can be billed per token", async () => {
    const text = await footer({}, "100000000000000033");
    expect(text).toContain("· $0.5000");
    expect(text).toContain("over the $0.10 soft cap");
    expect(text).not.toContain("plan");
  });
});

describe("small jobs through the CLI", () => {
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
    vi.fn(async function* () {
      yield { type: "system", subtype: "init" };
      yield { type: "result", ...result };
    }) as unknown as typeof query;

  it("asks with no tools, no project files and no saved transcript", async () => {
    const run = answering({ subtype: "success", is_error: false, structured_output: { title: "Hi" } });
    await expect(askClaudeCli(question, run)).resolves.toEqual({ title: "Hi" });
    const { options } = vi.mocked(run).mock.calls[0][0];
    expect(options).toMatchObject({ tools: [], settingSources: [], persistSession: false, model: "m" });
  });

  it("fails on a used-up plan and on an answer without the shape", async () => {
    await expect(
      askClaudeCli(question, answering({ subtype: "success", is_error: true, result: "You've hit your limit" })),
    ).rejects.toThrow("hit your limit");
    await expect(
      askClaudeCli(question, answering({ subtype: "error_max_turns", is_error: true, errors: [] })),
    ).rejects.toThrow("error_max_turns");
  });

  it("lists the full ids behind the CLI's short names", async () => {
    const run = vi.fn(() => ({
      supportedModels: async () => [
        { value: "default", resolvedModel: "claude-opus-5-5" },
        { value: "opus", resolvedModel: "claude-opus-5-5" },
        { value: "haiku", resolvedModel: "claude-haiku-5-5" },
        { value: "odd" },
      ],
    })) as unknown as typeof query;
    await expect(listClaudeCliModels(run)).resolves.toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  });
});
