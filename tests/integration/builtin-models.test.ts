import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinModelIds, fetchAnthropicModels, isAnthropicApi, isBehindProxy, parseModelsResponse, withKnownWindows } from "../../src/providers/claude/models.js";
import { defaultModel, isModelOffered } from "../../src/shared/models.js";

const saved = process.env.ANTHROPIC_BASE_URL;
beforeEach(() => {
  delete process.env.ANTHROPIC_BASE_URL;
});
afterEach(() => {
  if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = saved;
});

describe("built-in model ids", () => {
  it("uses Anthropic's own ids when no proxy is configured", () => {
    expect(isAnthropicApi()).toBe(true);
    expect(defaultModel()).toBe("claude-opus-5-5");
    expect(builtinModelIds()).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  });

  it("treats an explicit api.anthropic.com base URL the same way", () => {
    process.env.ANTHROPIC_BASE_URL = "https://api.anthropic.com/";
    expect(defaultModel()).toBe("claude-opus-5-5");
  });

  it("keeps the prefixed ids behind a proxy", () => {
    process.env.ANTHROPIC_BASE_URL = "http://localhost:4321";
    expect(isAnthropicApi()).toBe(false);
    expect(defaultModel()).toBe("anthropic.claude-opus-5-5");
  });

  it("does not mistake a lookalike host or a broken URL for Anthropic", () => {
    process.env.ANTHROPIC_BASE_URL = "https://api.anthropic.com.example.net";
    expect(isAnthropicApi()).toBe(false);
    process.env.ANTHROPIC_BASE_URL = "not a url";
    expect(isAnthropicApi()).toBe(false);
  });
});

describe("whether conversations go through a proxy", () => {
  const proxy = "http://localhost:4321";

  it("is what the CLI does with the addresses it gets", () => {
    expect(isBehindProxy({})).toBe(false);
    expect(isBehindProxy({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(false);
    expect(isBehindProxy({ ANTHROPIC_BASE_URL: proxy })).toBe(true);
    // Conversations can have an address of their own.
    expect(isBehindProxy({ SDK_ANTHROPIC_BASE_URL: proxy })).toBe(true);
    expect(isBehindProxy({ ANTHROPIC_BASE_URL: proxy, SDK_ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(false);
  });

  it("is not so with a cloud account, which beats the address", () => {
    expect(isBehindProxy({ ANTHROPIC_BASE_URL: proxy, CLAUDE_CODE_USE_BEDROCK: "1" })).toBe(false);
  });

  it("does not take the bot's own address for that of another environment", () => {
    process.env.ANTHROPIC_BASE_URL = proxy;
    expect(isBehindProxy({})).toBe(false);
  });
});

describe("Anthropic model catalog", () => {
  it("reads the output limit from max_tokens", () => {
    expect(
      parseModelsResponse({ data: [{ id: "claude-opus-5-5", max_input_tokens: 10, max_tokens: 5 }] }),
    ).toEqual([{ id: "claude-opus-5-5", mode: undefined, maxInputTokens: 10, maxOutputTokens: 5 }]);
  });

  it("accepts the short name of a model listed by its dated id", () => {
    const ids = ["claude-sonnet-4-5-20250929", "claude-opus-5-5"];
    expect(isModelOffered("claude-sonnet-4-5", ids)).toBe(true);
    expect(isModelOffered("claude-opus-5-5", ids)).toBe(true);
    expect(isModelOffered("claude-sonnet-4", ids)).toBe(false);
    expect(isModelOffered("claude-opus-5", ids)).toBe(false);
  });

  it("lists models through the SDK client", async () => {
    const list = vi.fn().mockResolvedValue({ data: [{ id: "claude-opus-5-5" }] });
    const models = await fetchAnthropicModels({ models: { list } } as never);
    expect(models.map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(list).toHaveBeenCalledOnce();
  });
});

describe("how much a model takes, by a proxy's list", () => {
  const sizes = (listed: Record<string, number | undefined>) =>
    Object.fromEntries(withKnownWindows(Object.entries(listed).map(([id, maxInputTokens]) => ({ id, maxInputTokens }))).map((m) => [m.id, m.maxInputTokens]));

  it("is put right for a Claude model that the proxy only guesses", () => {
    expect(sizes({ "anthropic.claude-opus-5-6": 200_000, "claude-sonnet-5-6": undefined, "claude-haiku-5-5": 1_000_000 })).toEqual({
      "anthropic.claude-opus-5-6": 1_000_000, "claude-sonnet-5-6": 1_000_000, "claude-haiku-5-5": 1_000_000,
    });
  });

  it("stays where the list knows better, or nobody else does", () => {
    const listed = {
      "claude-haiku-4-5": 200_000, // really has that
      "claude-opus-5-5": 128_000, // somebody chose it
      "bedrock-claude-sonnet-5-5": 200_000, // the other size is there too
      "bedrock-claude-sonnet-5-5-1m": 1_000_000,
      "some-model": 200_000,
      "some-other": undefined,
    };
    expect(sizes(listed)).toEqual(listed);
  });
});
