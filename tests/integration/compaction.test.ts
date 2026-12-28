// At how many tokens a conversation is summarised. It differs per agent, model and
// server, and one function has to know it everywhere it is shown or compared.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConversationView, buildDefaultsView } from "../../src/bot/model-show.js";
import { initDb, setChannelConfig } from "../../src/db/index.js";
import { claude } from "../../src/providers/claude/index.js";
import { codex } from "../../src/providers/codex/index.js";
import type { ProviderModel } from "../../src/providers/types.js";
import { compactionReport, contextUse, hasLittleRoom, noteWindow, summaryLimit } from "../../src/sdk/compaction.js";
import { destinationOf } from "../../src/sdk/destination.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { invalidateModelCache, listModels, rememberWindow } from "../../src/shared/models.js";

vi.mock("../../src/shared/paths.js", async (original) => ({
  ...((await original()) as object),
  DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-compaction-")),
}));

const OPUS: ProviderModel = { id: "claude-opus-5-5", mode: "chat", maxInputTokens: 1_000_000, maxOutputTokens: 128_000 };
const HAIKU: ProviderModel = { id: "claude-haiku-5-5", mode: "chat", maxInputTokens: 200_000, maxOutputTokens: 64_000 };

async function offer(...models: ProviderModel[]): Promise<void> {
  invalidateModelCache();
  vi.spyOn(claude, "listModels").mockResolvedValue(models);
  await listModels({ force: true });
}

const setWindow = (tokens: string) => vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", tokens);
const setPercent = (percent: string) => vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", percent);
const at = (model: string) => summaryLimit({ provider: claude, model });

beforeAll(() => initDb());
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  setWindow("");
  setPercent("");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  invalidateModelCache();
  resetAppConfigCache();
});

describe("Claude's limit", () => {
  // The first four were measured with the real CLI, see compaction-cli.test.ts.
  it.each([
    [100_000, 128_000, 80, 64_000],
    [150_000, 128_000, 80, 104_000],
    [65_536, 8_192, 80, 44_344],
    [131_072, 8_192, 80, 98_304],
    [200_000, 64_000, 80, 144_000],
    [400_000, 128_000, 80, 304_000],
    [32_768, 8_192, 80, 11_576],
    [200_000, 64_000, 95, 167_000],
    [200_000, undefined, 50, 90_000],
  ])("with a window of %d, %s tokens of output and a percentage of %d is %d", (window, maxOutput, percent, expected) => {
    expect(claude.compaction.limit({ window, maxOutput }, percent)).toBe(expected);
  });

  it("is up to the CLI without a percentage or a window", () => {
    expect(claude.compaction.limit({ window: 200_000 }, undefined)).toBeUndefined();
    expect(claude.compaction.limit({}, 80)).toBeUndefined();
  });

  it("is each model's own, up to the operator's window", async () => {
    await offer(OPUS, HAIKU);
    expect(at(OPUS.id)).toBe(304_000);
    expect(at(HAIKU.id)).toBe(144_000);
    setWindow("150000");
    expect([at(OPUS.id), at(HAIKU.id)]).toEqual([104_000, 104_000]);
    setWindow("200k");
    expect([at(OPUS.id), at(HAIKU.id)]).toEqual([144_000, 144_000]);
    setWindow("1M");
    expect(at(OPUS.id)).toBe(784_000);
    setWindow("20000"); // the CLI takes 100000 at least
    expect(at(OPUS.id)).toBe(64_000);
    setWindow("0");
    expect([at(OPUS.id), at(HAIKU.id)]).toEqual([784_000, 144_000]);
    setPercent("0");
    expect(at(OPUS.id)).toBeUndefined();
  });

  it("goes by less when the CLI takes the model to be smaller than the list says", async () => {
    await offer(OPUS);
    rememberWindow(OPUS.id, 200_000);
    expect(at(OPUS.id)).toBe(144_000);
    rememberWindow(OPUS.id, 2_000_000);
    expect(at(OPUS.id)).toBe(304_000);
  });

  it("goes by the operator's window while nobody says how much the model takes", () => {
    expect(at("claude-unlisted-1")).toBe(304_000);
  });
});

describe("Claude's limit behind a proxy", () => {
  it("does not go by the size of a reply that only the proxy's list has", async () => {
    await offer({ id: "some-proxy-model", mode: "chat", maxInputTokens: 128_000, maxOutputTokens: 8_192 });
    expect(at("some-proxy-model")).toBe(86_400);
    expect(destinationOf({ provider: claude, pinned: "some-proxy-model" }).takesUpTo).toBe(86_400);
  });
});

describe("Codex's limit", () => {
  it("is a share of the whole window, which only Codex knows", () => {
    expect(codex.compaction.limit({ window: 272_000 }, 80)).toBe(217_600);
    setWindow("150000"); // Claude's
    expect(summaryLimit({ provider: codex, model: "codex/default" })).toBeUndefined();
  });
});

describe("a model server's limit", () => {
  beforeEach(() => {
    vi.stubEnv("LOCAL_LLM_CONTEXT", "131072");
    setWindow("150000");
  });

  it("comes from its own entry, not from the operator's window", () => {
    expect(summaryLimit({ provider: claude, server: "local" })).toBe(98_304);
    vi.stubEnv("LOCAL_LLM_CONTEXT", "300000");
    expect(summaryLimit({ provider: claude, server: "local" })).toBe(233_446);
  });

  it("is lower once its agent said that it goes by less, whatever the cloud's model of that name takes", () => {
    noteWindow({ provider: claude, server: "local", model: OPUS.id }, 100_000);
    expect(summaryLimit({ provider: claude, server: "local" })).toBe(73_446);
    setWindow("");
    expect(at(OPUS.id)).toBe(304_000);
  });

  // Measured with Codex 0.180.0: it takes 31129 for a model of 32768.
  it("leaves out what Codex keeps for itself", () => {
    const room = codex.compaction.serverRoom({ contextTokens: 32_768, maxOutputTokens: 8_192 });
    expect(room).toEqual({ window: 31_129 });
    expect(codex.compaction.limit(room, 80)).toBe(24_903);
  });
});

describe("what a model can take over", () => {
  it("goes by its own window, so a low limit that counts for all models moves nobody", async () => {
    await offer(OPUS, HAIKU);
    setWindow("150000");
    expect(destinationOf({ provider: claude, pinned: HAIKU.id }).takesUpTo).toBe(144_000);
    expect(destinationOf({ provider: claude, pinned: OPUS.id }).takesUpTo).toBe(784_000);
    invalidateModelCache();
    expect(destinationOf({ provider: claude, pinned: HAIKU.id }).takesUpTo).toBeUndefined();
  });

  it("does not depend on which models have run since the start", () => {
    noteWindow({ provider: codex, model: "codex/b" }, 258_400);
    expect(summaryLimit({ provider: codex, model: "codex/b" })).toBe(206_720);
    expect(destinationOf({ provider: codex, pinned: "codex/b" })).toMatchObject({ window: undefined, takesUpTo: undefined });
  });
});

describe("the log at the start", () => {
  it("says at how many tokens, per size of model", async () => {
    await offer(OPUS, HAIKU, { ...HAIKU, id: "claude-sonnet-5-5", maxInputTokens: 1_000_000 });
    expect(compactionReport()).toEqual({
      summaries: ["Claude summarises a conversation at 144k tokens (200k models), 304k (1M models)"],
      warnings: [],
    });
  });

  it("says so once for models that end up at the same limit", async () => {
    await offer(OPUS, HAIKU);
    setWindow("180000");
    expect(compactionReport().summaries).toEqual(["Claude summarises a conversation at 128k tokens"]);
  });

  it("says what is known without a model list", () => {
    expect(compactionReport().summaries).toEqual(["Claude summarises a conversation at 304k tokens, earlier with a model that takes less"]);
    setPercent("0");
    expect(compactionReport().summaries).toEqual(["Claude summarises a conversation when it sees fit"]);
  });

  it("warns about a limit that leaves too little room, and names the setting", async () => {
    await offer(OPUS);
    setWindow("100000");
    const [warning, ...others] = compactionReport().warnings;
    expect(others).toEqual([]);
    expect(warning).toContain("64k tokens");
    expect(warning).toMatch(/Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW` \(now 100000\) in \.env/);
  });

  it("does not warn about a small model that nobody uses, and leaves out those too small for a conversation", async () => {
    const small = { ...HAIKU, id: "some-small-model", maxInputTokens: 128_000 };
    await offer(OPUS, small, { ...small, id: "some-tiny-model", maxInputTokens: 8_000 });
    expect(compactionReport()).toEqual({
      summaries: ["Claude summarises a conversation at 86k tokens (128k models), 304k (1M models)"],
      warnings: [],
    });
    vi.stubEnv("ANTHROPIC_MODEL", small.id);
    const [warning] = compactionReport().warnings;
    expect(warning).toMatch(/some-small-model.* at 86k tokens/);
    // A larger setting would change nothing for it.
    setWindow("150000");
    expect(compactionReport().warnings[0]).not.toContain("COMPACT_WINDOW");
  });

  it("names the percentage when that is what is low", async () => {
    await offer(HAIKU);
    setPercent("40");
    const [warning] = compactionReport().warnings;
    expect(warning).toContain("Raise `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (now 40) in .env");
    expect(warning).not.toContain("COMPACT_WINDOW");
  });

  it("judges a model server by its own size, and a lean one by what it loads", async () => {
    await offer(OPUS);
    vi.stubEnv("LOCAL_LLM_BASE_URL", "http://localhost:8080");
    vi.stubEnv("LOCAL_LLM_CONTEXT", "32768");
    expect(compactionReport()).toMatchObject({
      summaries: [expect.any(String), "Model server local summarises a conversation at 12k tokens"],
      warnings: [],
    });
    vi.stubEnv("LOCAL_LLM_CONTEXT", "65536");
    expect(compactionReport().warnings).toEqual([]);
    vi.stubEnv("LOCAL_LLM_CONTEXT", "131072");
    setPercent("40");
    expect(compactionReport().warnings.at(-1)).toMatch(/server local .*Raise `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` \(now 40\)/);
    setPercent("");
    vi.stubEnv("LOCAL_LLM_CONTEXT", "65536");
    vi.stubEnv("LOCAL_LLM_LEAN", "off");
    expect(compactionReport().warnings).toEqual([expect.stringMatching(/Model server local.*44k tokens.*`LOCAL_LLM_CONTEXT`.*`LOCAL_LLM_LEAN=on`/)]);
  });
});

describe("room left after a summary", () => {
  it.each([
    [64_000, 54_700, true], // ended in the CLI's error
    [104_000, 54_700, false], // twelve summaries, and it got there
    [304_000, 54_700, false],
    [11_576, 6_000, false],
  ])("a limit of %d with %d left over: too little is %s", (limit, after, expected) => {
    expect(hasLittleRoom(limit, after)).toBe(expected);
  });
});

describe("how full a conversation is, for the footer", () => {
  it("counts up to where it is summarised, for each model", async () => {
    await offer(OPUS, HAIKU);
    expect(contextUse(59_400, { provider: claude, model: OPUS.id })).toBe("context 59k of 304k (20%)");
    expect(contextUse(59_400, { provider: claude, model: HAIKU.id })).toBe("context 59k of 144k (41%)");
    setWindow("100000");
    expect(contextUse(66_000, { provider: claude, model: HAIKU.id })).toBe("context 66k of 64k (103%)");
  });

  it("counts up to the end of the window where the agent decides itself", () => {
    setWindow("0");
    setPercent("0");
    expect(contextUse(39_000, { provider: claude, model: HAIKU.id }, 200_000)).toBe("context 39k of 200k window (20%)");
    expect(contextUse(39_000, { provider: claude, model: HAIKU.id })).toBe("context 39k");
    expect(contextUse(39_000, { provider: codex, model: "codex/default" })).toBe("context 39k");
  });
});

describe("/model show", () => {
  const fieldsOf = (view: ReturnType<typeof buildConversationView>) =>
    Object.fromEntries((view.toJSON().fields ?? []).map(({ name, value }) => [name, value]));

  it("says at how many tokens this conversation is summarised, and how full it is", async () => {
    await offer(OPUS, HAIKU);
    setChannelConfig("100000000000000041", {
      settings: { threadModel: HAIKU.id, provider: "claude", server: false, sdkSessionId: "a", contextTokens: 59_400 },
    });
    expect(fieldsOf(buildConversationView("100000000000000041"))["Summarised at"]).toBe("**144k tokens**\n59k in use");
  });

  it("says it for a new thread in a channel too", async () => {
    await offer(OPUS, HAIKU);
    setChannelConfig("100000000000000042", { settings: { threadModel: OPUS.id } });
    const view = buildDefaultsView("100000000000000042", await listModels());
    expect(fieldsOf(view).Model).toContain("1,000,000 tokens of context, summarised at 304k");
  });
});
