import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSdkEnv } from "../../src/sdk/env.js";
import {
  buildLocalModelEnv,
  getFreeModelConfig,
  getLocalModelConfig,
  isFreeModelConfigured,
  isLeanFree,
  resolveLocalEndpoint,
  resolveLocalModelFlag,
} from "../../src/shared/local-model.js";
import {
  applyThreadModelChoice,
  describeThreadModelChoice,
  pinnedModel,
  resolveThreadModelChoice,
} from "../../src/shared/thread-model.js";

const file = { baseUrl: "http://gateway:3001/v1", model: "" };

describe("free gateway", () => {
  beforeEach(() => {
    vi.stubEnv("FREE_LLM_BASE_URL", "http://gateway:3001");
    vi.stubEnv("FREE_LLM_API_KEY", "gateway-key");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is offered only with an address and a key", () => {
    expect(isFreeModelConfigured({}, file)).toBe(false);
    expect(isFreeModelConfigured({ FREE_LLM_API_KEY: "k" }, { baseUrl: "", model: "" })).toBe(false);
    expect(isFreeModelConfigured({ FREE_LLM_API_KEY: "k" }, file)).toBe(true);

    expect(resolveThreadModelChoice("Free", [])).toEqual({ kind: "free" });
    vi.stubEnv("FREE_LLM_API_KEY", "");
    expect(resolveThreadModelChoice("free", ["claude-opus-5-5"])).toBeUndefined();
  });

  it("resolves thread first, then parent", () => {
    expect(resolveLocalEndpoint(undefined, { localModel: "free" })).toBe("free");
    expect(resolveLocalEndpoint({ localModel: true }, { localModel: "free" })).toBe("local");
    expect(resolveLocalEndpoint({ localModel: "free" }, { localModel: true })).toBe("free");
    expect(resolveLocalEndpoint({ localModel: false }, { localModel: "free" })).toBeUndefined();
    expect(resolveLocalEndpoint({ localModel: "yes" }, undefined)).toBeUndefined();
  });

  it("replaces a pinned cloud model, and is replaced by one", () => {
    const free = applyThreadModelChoice({ threadModel: "claude-opus-5-5" }, { kind: "free" });
    expect(free).toEqual({ localModel: "free" });
    expect(resolveLocalModelFlag(free, undefined)).toBe(true);
    expect(pinnedModel(free, { threadModel: "claude-opus-5-5" })).toBeUndefined();
    expect(describeThreadModelChoice({ kind: "free" })).toBe("🆓 free");

    const cloud = applyThreadModelChoice(free, { kind: "model", id: "claude-opus-5-5" });
    expect(resolveLocalEndpoint(cloud, undefined)).toBeUndefined();
  });

  it("sends the gateway its own key, never the cloud credentials", () => {
    const env = buildSdkEnv({
      source: { ANTHROPIC_AUTH_TOKEN: "secret", SDK_ANTHROPIC_API_KEY: "secret2", SDK_ANTHROPIC_BASE_URL: "http://cloud" },
      overrides: buildLocalModelEnv(getFreeModelConfig({ FREE_LLM_API_KEY: "k" }, file)),
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://gateway:3001");
    expect(env.ANTHROPIC_API_KEY).toBe("k");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("k");
    expect(env.ANTHROPIC_MODEL).toBe("auto");
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("65536");
  });

  it("leaves the local model's settings alone", () => {
    expect(getLocalModelConfig(process.env, { baseUrl: "http://gpu:8080", model: "m" })).toMatchObject({
      baseUrl: "http://gpu:8080", model: "m", apiKey: "sk-local",
    });
  });

  it("is lean unless turned off", () => {
    expect(isLeanFree({})).toBe(true);
    expect(isLeanFree({ FREE_LLM_LEAN: "off" })).toBe(false);
  });
});
