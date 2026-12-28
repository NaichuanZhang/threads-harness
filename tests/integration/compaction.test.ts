// At how many tokens a conversation is summarised. It differs per agent, model and
// server, and one function has to know it everywhere it is shown or compared.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConversationView, buildDefaultsView } from "../../src/bot/model-show.js";
import { initDb, setChannelConfig } from "../../src/db/index.js";
import { claude } from "../../src/providers/claude/index.js";
import { codex } from "../../src/providers/codex/index.js";
import type { ProviderModel } from "../../src/providers/types.js";
import { hasLittleRoom, type CompactAt } from "../../src/providers/compact-at.js";
import { compactionReport, contextUse, limitInWords, noteWindow, summaryLimit } from "../../src/sdk/compaction.js";
import { destinationOf } from "../../src/sdk/destination.js";
import { compactAtNow } from "../../src/sdk/tuning.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { invalidateModelCache, listModels, modelWindows, rememberWindow } from "../../src/shared/models.js";

vi.mock("../../src/shared/paths.js", async (original) => ({
  ...((await original()) as object),
  DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-compaction-")),
}));

const OPUS: ProviderModel = { id: "claude-opus-5-5", mode: "chat", maxInputTokens: 1_000_000, maxOutputTokens: 128_000 };
const HAIKU: ProviderModel = { id: "claude-haiku-4-5", mode: "chat", maxInputTokens: 200_000, maxOutputTokens: 64_000 };

async function offer(...models: ProviderModel[]): Promise<void> {
  invalidateModelCache();
  vi.spyOn(claude, "listModels").mockResolvedValue(models);
  await listModels({ force: true });
}

const setWindow = (tokens: string) => vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", tokens);
const setPercent = (percent: string) => vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", percent);
const at = (model: string, compactAt: CompactAt = compactAtNow()) => summaryLimit({ provider: claude, model }, compactAt);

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

describe("Claude's limit while nobody sets one", () => {
  it.each([
    [1_000_000, 300_000], // never more, because each request sends all of it
    [2_000_000, 300_000],
    [400_000, 280_000],
    [200_000, 140_000],
    [128_000, 90_000], // 70% would leave too little room
    [100_000, 67_000], // all there is, without a reply and the last 13,000
    [20_000, 0],
  ])("with a window of %d is %d", (window, expected) => {
    expect(claude.compaction.limit({ window }, "usual")).toBe(expected);
  });

  it("is each model's own, and what counts for a 1M model while nobody says how much one takes", async () => {
    expect(at("claude-unlisted-1")).toBe(300_000);
    await offer(OPUS, HAIKU);
    expect([at(OPUS.id), at(HAIKU.id)]).toEqual([300_000, 140_000]);
  });

  it("goes by less when the CLI takes the model to be smaller than the list says", async () => {
    await offer(OPUS);
    rememberWindow(OPUS.id, 200_000);
    expect(at(OPUS.id)).toBe(140_000);
    rememberWindow(OPUS.id, 2_000_000);
    expect(at(OPUS.id)).toBe(300_000);
  });
});

describe("a model's size in data/config.json", () => {
  it("comes before the provider's list, also for a model that is not on it", async () => {
    const config = path.join(mkdtempSync(path.join(tmpdir(), "harness-sizes-")), "config.json");
    writeFileSync(config, JSON.stringify({ modelWindows: { [OPUS.id]: 200_000, "claude-unlisted-1": 400_000 } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", config);
    resetAppConfigCache();
    await offer(OPUS, HAIKU);
    expect([at(OPUS.id), at("claude-unlisted-1")]).toEqual([140_000, 280_000]);
    expect(modelWindows(claude)).toEqual({ [OPUS.id]: 200_000, [HAIKU.id]: 200_000, "claude-unlisted-1": 400_000 });
    expect(modelWindows(codex)).toEqual({});
  });
});

describe("a share of the model's window", () => {
  it("is that share, with room to work after a summary and for a reply", async () => {
    await offer(OPUS, HAIKU);
    expect([10, 30, 50, 95].map((share) => at(OPUS.id, share))).toEqual([100_000, 300_000, 500_000, 950_000]);
    expect([10, 30, 50, 95].map((share) => at(HAIKU.id, share))).toEqual([90_000, 90_000, 100_000, 167_000]);
  });

  it("counts for the operator's variables too, which mean something else", async () => {
    await offer(OPUS);
    setPercent("50");
    expect(at(OPUS.id)).toBe(190_000);
    expect(at(OPUS.id, 50)).toBe(500_000);
  });

  it("leaves a lean server as little as it needs", () => {
    vi.stubEnv("LOCAL_LLM_CONTEXT", "65536");
    expect([10, 30, 90].map((share) => summaryLimit({ provider: claude, server: "local" }, share))).toEqual([9_000, 19_661, 44_344]);
  });

  it("is half of a small window at least for Codex", () => {
    expect([10, 30, 80].map((share) => codex.compaction.limit({ window: 258_400 }, share))).toEqual([60_000, 77_520, 206_720]);
    expect(codex.compaction.limit({ window: 31_129 }, 10)).toBe(15_564);
  });
});

describe("Claude's limit by the operator's variables", () => {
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
    setPercent(String(percent));
    expect(claude.compaction.limit({ window, maxOutput }, "env")).toBe(expected);
  });

  it("is up to the CLI without a percentage or a window", () => {
    expect(claude.compaction.limit({}, "env")).toBeUndefined();
    setPercent("0");
    expect(claude.compaction.limit({ window: 200_000 }, "env")).toBeUndefined();
  });

  it("is each model's own, up to the operator's window", async () => {
    await offer(OPUS, HAIKU);
    setPercent("80");
    expect([at(OPUS.id), at(HAIKU.id)]).toEqual([304_000, 144_000]);
    setPercent("");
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

  it("goes by the operator's window while nobody says how much the model takes", () => {
    setPercent("80");
    expect(at("claude-unlisted-1")).toBe(304_000);
  });
});

describe("Claude's limit behind a proxy", () => {
  it("does not go by the size of a reply that only the proxy's list has", async () => {
    await offer({ id: "some-proxy-model", mode: "chat", maxInputTokens: 128_000, maxOutputTokens: 8_192 });
    expect(at("some-proxy-model", 74)).toBe(94_720);
    expect(at("some-proxy-model", 90)).toBe(95_000);
  });
});

describe("Codex's limit", () => {
  it("is a share of the whole window, which only Codex knows", () => {
    expect(codex.compaction.limit({ window: 272_000 }, "usual")).toBe(190_400);
    expect(summaryLimit({ provider: codex, model: "codex/default" }, "usual")).toBeUndefined();
    setWindow("150000"); // Claude's
    expect(codex.compaction.limit({ window: 272_000 }, "env")).toBe(217_600);
    expect(summaryLimit({ provider: codex, model: "codex/default" }, "env")).toBeUndefined();
  });
});

describe("a model server's limit", () => {
  beforeEach(() => {
    vi.stubEnv("LOCAL_LLM_CONTEXT", "131072");
  });
  const limit = () => summaryLimit({ provider: claude, server: "local" }, compactAtNow());

  it("comes from its own entry, not from the operator's window", () => {
    expect(limit()).toBe(91_750);
    setWindow("150000");
    expect(limit()).toBe(98_304);
    vi.stubEnv("LOCAL_LLM_CONTEXT", "300000");
    expect(limit()).toBe(233_446);
  });

  it("is lower once its agent said that it goes by less, whatever the cloud's model of that name takes", () => {
    noteWindow({ provider: claude, server: "local", model: OPUS.id }, 100_000);
    expect(limit()).toBe(78_808);
    expect(at(OPUS.id)).toBe(300_000);
  });

  // Measured with Codex 0.180.0: it takes 31129 for a model of 32768.
  it("leaves out what Codex keeps for itself", () => {
    const room = codex.compaction.serverRoom({ contextTokens: 32_768, maxOutputTokens: 8_192 });
    expect(room).toEqual({ window: 31_129 });
    expect(codex.compaction.limit(room, "usual")).toBe(21_790);
  });
});

describe("what a model can take over", () => {
  it("goes by its own window, so a low limit that counts for all models moves nobody", async () => {
    await offer(OPUS, HAIKU);
    setWindow("150000");
    expect(destinationOf({ provider: claude, pinned: HAIKU.id }).takesUpTo).toBe(140_000);
    expect(destinationOf({ provider: claude, pinned: OPUS.id }).takesUpTo).toBe(700_000);
    invalidateModelCache();
    expect(destinationOf({ provider: claude, pinned: HAIKU.id }).takesUpTo).toBeUndefined();
  });

  it("does not depend on which models have run since the start", () => {
    noteWindow({ provider: codex, model: "codex/b" }, 258_400);
    expect(summaryLimit({ provider: codex, model: "codex/b" }, "usual")).toBe(180_880);
    expect(destinationOf({ provider: codex, pinned: "codex/b" })).toMatchObject({ window: undefined, takesUpTo: undefined });
  });
});

describe("the log at the start", () => {
  it("says at how many tokens, per size of model", async () => {
    await offer(OPUS, HAIKU, { ...HAIKU, id: "claude-sonnet-5-5", maxInputTokens: 1_000_000 });
    expect(compactionReport()).toEqual({
      summaries: ["Claude summarises a conversation at 140k tokens (200k models), 300k (1M models)"],
      warnings: [],
    });
  });

  it("says so once for models that end up at the same limit", async () => {
    await offer(OPUS, HAIKU);
    setWindow("180000");
    expect(compactionReport().summaries).toEqual(["Claude summarises a conversation at 128k tokens"]);
  });

  it("says what is known without a model list", () => {
    expect(compactionReport().summaries).toEqual(["Claude summarises a conversation at 300k tokens, earlier with a model that takes less"]);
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
      summaries: ["Claude summarises a conversation at 90k tokens (128k models), 300k (1M models)"],
      warnings: [],
    });
    vi.stubEnv("ANTHROPIC_MODEL", small.id);
    expect(compactionReport().warnings).toEqual([]);
    // A larger setting would change nothing for it.
    setWindow("150000");
    const [warning] = compactionReport().warnings;
    expect(warning).toMatch(/some-small-model.* at 86k tokens/);
    expect(warning).not.toContain("COMPACT_WINDOW");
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

describe("what to change when there is too little room", () => {
  const advice = (window: number, compactAt: CompactAt) => claude.compaction.advice({ window, compactAt });

  it("is the command, unless the model has no more", () => {
    expect(advice(1_000_000, "usual")).toMatch(/^Set a higher share with `\/autocompact`\. Shorter CLAUDE\.md/);
    expect(advice(200_000, 40)).toContain("`/autocompact`");
    for (const share of [80, 95]) expect(advice(200_000, share)).toBe("Shorten the CLAUDE.md files, or use a model with a larger context window.");
    expect(advice(128_000, "usual")).not.toContain("/autocompact");
  });

  it("is also a way out of the operator's variables", () => {
    setWindow("100000");
    expect(advice(1_000_000, "env")).toMatch(/Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW` \(now 100000\) in \.env and restart the bot, or set a share with `\/autocompact`/);
    setWindow("");
    setPercent("40");
    expect(codex.compaction.advice({ window: 258_400, compactAt: "env" })).toMatch(/`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` \(now 40\).*`\/autocompact`/);
  });

  it("is the command for Codex too, while a higher share leaves more", () => {
    expect(codex.compaction.advice({ window: 258_400, compactAt: "usual" })).toBe("Set a higher share with `/autocompact`.");
    expect(codex.compaction.advice({ window: 258_400, compactAt: 95 })).toContain("larger context window");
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
  it("counts both in shares of the model's window", async () => {
    await offer(OPUS, HAIKU);
    expect(contextUse(59_400, { provider: claude, model: OPUS.id }, "usual")).toBe("context 59k of 1M (6%) · summarises at 30%");
    expect(contextUse(59_400, { provider: claude, model: HAIKU.id }, "usual")).toBe("context 59k of 200k (30%) · summarises at 70%");
    expect(contextUse(59_400, { provider: claude, model: HAIKU.id }, 20)).toBe("context 59k of 200k (30%) · summarises at 45%");
    setWindow("100000");
    expect(contextUse(66_000, { provider: claude, model: HAIKU.id }, "env")).toBe("context 66k of 200k (33%) · summarises at 32%");
  });

  it("says what is known where the agent decides itself, or nobody knows the size", () => {
    expect(contextUse(39_000, { provider: claude, model: HAIKU.id }, "usual")).toBe("context 39k · summarises at 300k");
    expect(contextUse(39_000, { provider: codex, model: "codex/default" }, "usual")).toBe("context 39k");
    setWindow("0");
    setPercent("0");
    expect(contextUse(39_000, { provider: claude, model: HAIKU.id }, "env", 200_000)).toBe("context 39k of 200k (20%)");
    expect(contextUse(39_000, { provider: claude, model: HAIKU.id }, "env")).toBe("context 39k");
  });
});

describe("the limit in words", () => {
  it("says what is known", () => {
    const codexDefault = { provider: codex, model: "codex/default" };
    expect(limitInWords(codexDefault, "usual")).toBe("70% of the model's window, at most 300k tokens");
    expect(limitInWords(codexDefault, 40)).toBe("40% of the model's window");
    setPercent("0");
    expect(limitInWords(codexDefault, "env")).toBe("when Codex sees fit");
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
    expect(fieldsOf(buildConversationView("100000000000000041"))["Summarised at"]).toBe("**70% of 200k (140k tokens)**\nnothing set\n59k in use");
  });

  it("says it for a new thread in a channel too", async () => {
    await offer(OPUS, HAIKU);
    setChannelConfig("100000000000000042", { settings: { threadModel: OPUS.id } });
    const view = buildDefaultsView("100000000000000042", await listModels());
    expect(fieldsOf(view)["Summarised at"]).toBe("**30% of 1M (300k tokens)**\nnothing set");
    setWindow("150000");
    expect(fieldsOf(buildDefaultsView("100000000000000042", await listModels()))["Summarised at"]).toBe("**10% of 1M (104k tokens)**\nfrom `.env`");
  });
});
