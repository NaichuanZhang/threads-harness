import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_LLM_BASE_URL,
  DEFAULT_LOCAL_LLM_MODEL,
  LOCAL_BRIDGE_TOOLS,
  getLocalModelConfig,
  resolveLocalModelFlag,
  isLeanLocal,
} from "../../src/shared/local-model.js";
import { CLOUD_SWITCHES } from "../../src/providers/claude/auth.js";
import { buildLocalModelEnv, LOCAL_BUILTIN_TOOLS } from "../../src/providers/claude/local.js";
import { buildClaudeEnv } from "../../src/providers/claude/env.js";

describe("local model sessions", () => {
  it("is off by default", () => {
    expect(resolveLocalModelFlag(undefined, undefined)).toBe(false);
    expect(resolveLocalModelFlag({}, {})).toBe(false);
    expect(resolveLocalModelFlag({ localModel: 1 }, undefined)).toBe(false);
  });

  it("resolves thread first, then parent", () => {
    expect(resolveLocalModelFlag(undefined, { localModel: true })).toBe(true);
    expect(resolveLocalModelFlag({ localModel: true }, undefined)).toBe(true);
    // A thread can opt out under a local channel.
    expect(resolveLocalModelFlag({ localModel: false }, { localModel: true })).toBe(false);
  });

  it("defaults to a local server and normalises an OpenAI-style /v1 URL", () => {
    expect(getLocalModelConfig({})).toMatchObject({
      baseUrl: DEFAULT_LOCAL_LLM_BASE_URL,
      model: DEFAULT_LOCAL_LLM_MODEL,
      contextTokens: 32768,
    });
    const file = { baseUrl: "http://gpu-box:8080", model: "from-file" };
    expect(getLocalModelConfig({}, file)).toMatchObject(file);
    expect(getLocalModelConfig({ LOCAL_LLM_MODEL: "from-env" }, file).model).toBe("from-env");
    expect(getLocalModelConfig({ LOCAL_LLM_BASE_URL: "http://box:8080/v1/" }).baseUrl).toBe("http://box:8080");
    expect(getLocalModelConfig({ LOCAL_LLM_CONTEXT: "nope" }).contextTokens).toBe(32768);
  });

  it("points the child at the local server and never forwards cloud credentials", () => {
    const local = buildLocalModelEnv(getLocalModelConfig({ LOCAL_LLM_MODEL: "m" }));
    const env = buildClaudeEnv({
      source: {
        ANTHROPIC_BASE_URL: "http://cloud",
        ANTHROPIC_AUTH_TOKEN: "secret",
        SDK_ANTHROPIC_API_KEY: "secret2",
        SDK_ANTHROPIC_BASE_URL: "http://cloud2",
        SDK_ANTHROPIC_MODEL: "cloud-model",
      },
      overrides: local,
    });
    expect(env.ANTHROPIC_BASE_URL).toBe(DEFAULT_LOCAL_LLM_BASE_URL);
    expect(env.ANTHROPIC_MODEL).toBe("m");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("m");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-local");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-local");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("32768");
    expect(env.ENABLE_TOOL_SEARCH).toBe("false");
  });

  it("does not follow the bot to a cloud account or a socket, and leaves a proxy's headers and fields behind", () => {
    // Written out, so that one dropped from CLOUD_SWITCHES is noticed.
    const main = {
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_MANTLE: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      CLAUDE_CODE_USE_ANTHROPIC_AWS: "1",
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1",
      CLAUDE_CODE_USE_GATEWAY: "1",
      ANTHROPIC_UNIX_SOCKET: "/run/proxy.sock",
      ANTHROPIC_CUSTOM_HEADERS: "x-proxy-key: secret",
      CLAUDE_CODE_EXTRA_BODY: '{"proxy_key":"secret"}',
      CLAUDE_CODE_EXTRA_METADATA: '{"proxy_key":"secret"}',
    };
    expect(Object.keys(main)).toEqual(expect.arrayContaining([...CLOUD_SWITCHES]));
    const env = buildClaudeEnv({ source: main, overrides: buildLocalModelEnv(getLocalModelConfig({})) });
    for (const name of Object.keys(main)) expect(env[name], name).toBe("");
    // Sessions that are not local keep them.
    expect(buildClaudeEnv({ source: main })).toMatchObject(main);
  });

  it("compacts by the local window, not by the operator's cloud one", () => {
    const env = buildClaudeEnv({
      source: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000" },
      overrides: buildLocalModelEnv(getLocalModelConfig({ LOCAL_LLM_CONTEXT: "131072" })),
    });
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("131072");
  });

  it("keeps the lean tool set small", () => {
    expect(LOCAL_BUILTIN_TOOLS).toContain("Bash");
    expect(LOCAL_BRIDGE_TOOLS).toEqual(["send_message", "send_file", "memory_search"]);
  });

  it("is lean below 128000 tokens of context unless overridden", () => {
    expect(isLeanLocal({})).toBe(true);
    // The full set of tools and the notes would be summarised again and again there.
    expect(isLeanLocal({ LOCAL_LLM_CONTEXT: "65536" })).toBe(true);
    expect(isLeanLocal({ LOCAL_LLM_CONTEXT: "128000" })).toBe(false);
    expect(isLeanLocal({ LOCAL_LLM_CONTEXT: "131072" })).toBe(false);
    expect(isLeanLocal({ LOCAL_LLM_CONTEXT: "131072", LOCAL_LLM_LEAN: "on" })).toBe(true);
    expect(isLeanLocal({ LOCAL_LLM_CONTEXT: "32768", LOCAL_LLM_LEAN: "off" })).toBe(false);
  });
});
