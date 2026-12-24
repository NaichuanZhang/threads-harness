import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAnthropicApi } from "../../src/providers/claude/auth.js";
import { builtinModelIds, fetchAnthropicModels, parseModelsResponse } from "../../src/providers/claude/models.js";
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
