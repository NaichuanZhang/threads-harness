// A model or an effort is tried out before it is changed, by every command that can change
// one. What is tried, and that nothing changes when it does not answer. The test itself is
// a stand-in here; try-model-cli.test.ts has the real one.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Candidate, Failure } from "../../src/sdk/try-model.js";

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
const dir = mkdtempSync(join(tmpdir(), "model-check-"));
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
const host = { baseUrl: "https://models.example.com", model: "org/Flash", contextTokens: 200_000, efforts: ["low", "high"] };
const plain = { baseUrl: "https://plain.example.com", model: "org/Plain" };
writeFileSync(join(dir, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [FRIEND] }, modelServers: { host, plain, keyed: { ...plain, apiKey: "${NO_SUCH_KEY}" } } }));
vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map((id) => ({ id })) }), { status: 200 }));

/** What was tried, and how that ends. */
const test = vi.hoisted(() => ({
  asked: [] as Candidate[][],
  ends: async (_: Candidate[]): Promise<Failure | undefined> => undefined,
  /** The conversations that are open. */
  open: [] as { channelId: string; parentId: string | null; destination?: object }[],
}));
vi.mock("../../src/sdk/index.js", async (original) => ({ ...(await original<object>()), activeSdkSessions: () => test.open }));
vi.mock("../../src/sdk/try-model.js", async (original) => ({
  ...(await original<object>()),
  firstFailure: async (candidates: Candidate[]) => {
    if (candidates.length === 0) return undefined;
    test.asked.push(candidates);
    return test.ends(candidates);
  },
}));

const { getChannelConfig, getConfig, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction, setCommandsCronService } = await import("../../src/bot/commands.js");
const { setModelFor } = await import("../../src/bot/model-switch.js");
const { claude } = await import("../../src/providers/claude/index.js");
const { codex } = await import("../../src/providers/codex/index.js");
const { CronService } = await import("../../src/cron/service.js");
const { getSelectedModel, invalidateModelCache, setSelectedModel } = await import("../../src/shared/models.js");
const { isAutoMode } = await import("../../src/shared/model-router.js");

const jobs = new CronService();
let n = 0;
let channelId: string, threadId: string;
beforeAll(() => {
  initDb();
  setCommandsCronService(jobs);
});
beforeEach(() => {
  for (const table of ["config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
  for (const { id } of jobs.list()) jobs.remove(id);
  invalidateModelCache();
  test.asked = [];
  test.ends = async () => undefined;
  test.open = [];
  channelId = `check-${++n}`;
  threadId = `${channelId}-thread`;
  setChannelConfig(threadId, { parentId: channelId, settings: {} });
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const broken = (canPass = false) => void (test.ends = async () => ({ label: "**x · Claude**", reason: "There is no such model.", canPass }));
/** The first test takes until `go()`, all others none. */
function slowFirst(): { go: () => void } {
  let go = () => {};
  const first = new Promise<void>((resolve) => (go = resolve));
  let isFirst = true;
  test.ends = async () => {
    if (!isFirst) return undefined;
    isFirst = false;
    await first;
    return undefined;
  };
  return { go: () => go() };
}
const names = (candidates: Candidate[] = []) => candidates.map(({ provider, server, model, effort }) => [server ?? provider.id, model, effort]);
/** What was tried last, without the objects. */
const tried = () => names(test.asked.at(-1));
const settings = (id = threadId) => getChannelConfig(id)?.settings ?? {};

async function slash(commandName: string, options: Record<string, string>, { inThread = true, userId = OPERATOR } = {}): Promise<string> {
  let last = "";
  const say = async (r: { content: string }) => void (last = r.content);
  const id = inThread ? threadId : channelId;
  const no = () => false;
  const { sub = null, ...given } = options;
  await handleInteraction({
    commandName, guildId: "guild", channelId: id, user: { id: userId, tag: "someone" },
    channel: { id, parentId: inThread ? channelId : null, isThread: () => inThread, isDMBased: no },
    options: { getString: (name: string) => given[name] ?? null, getSubcommand: () => sub, getChannel: () => null },
    isAutocomplete: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isChatInputCommand: () => true, isRepliable: () => true,
    reply: say, editReply: say, deferReply: async () => {},
  } as never);
  return last;
}
const model = (name: string, more: object = {}, at?: object) => slash("model", { sub: "set", name, ...more }, at);

describe("/model set in a thread", () => {
  it("tries the model with the effort that counts there, and then changes to it", async () => {
    setChannelConfig(channelId, { settings: { effort: "max" } });
    expect(await model("claude-sonnet-5-5")).toContain("sonnet-5-5 · Claude** answers here");
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", "max"]]);
    expect(settings()).toMatchObject({ threadModel: "claude-sonnet-5-5" });
  });

  it("changes nothing when it does not answer, and says why", async () => {
    await model("claude-sonnet-5-5");
    const before = settings();
    broken();
    expect(await model("host")).toBe("❌ Nothing changed: **x · Claude** did not pass a short test. There is no such model.");
    expect(tried()).toEqual([["host", "org/Flash", undefined]]);
    expect(settings()).toEqual(before);
    broken(true);
    expect(await model("plain")).toContain("-# This can pass by itself");
  });

  it("does not try what answers there already", async () => {
    await model("claude-sonnet-5-5");
    await model("claude-sonnet-5-5");
    expect(test.asked).toHaveLength(1);
  });

  it("keeps what was changed there while it was tried", async () => {
    test.ends = async () => {
      setChannelConfig(threadId, { settings: { ...settings(), cacheTtl: "5m" } });
      return undefined;
    };
    await model("claude-sonnet-5-5");
    expect(settings()).toMatchObject({ threadModel: "claude-sonnet-5-5", cacheTtl: "5m" });
  });

  it("tries every model that the router picks from", async () => {
    setSelectedModel("claude-haiku-5-5");
    await model("auto", { where: "everywhere" });
    expect(tried().map(([, id]) => id)).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(isAutoMode()).toBe(true);
  });
});

describe("/model set elsewhere", () => {
  const inChannel = { inThread: false };

  it("keeps a channel as it is when the model does not answer", async () => {
    broken();
    expect(await model("claude-haiku-5-5", {}, inChannel)).toContain("❌ Nothing changed");
    expect(settings(channelId)).toEqual({});
    test.ends = async () => void setChannelConfig(channelId, { settings: { effort: "low" } });
    expect(await model("claude-haiku-5-5", {}, inChannel)).toContain("✅ New threads");
    expect(settings(channelId)).toMatchObject({ threadModel: "claude-haiku-5-5", effort: "low" });
  });

  it("keeps the model for everywhere, and the router as it was", async () => {
    setSelectedModel("claude-haiku-5-5");
    broken();
    for (const name of ["claude-sonnet-5-5", "auto", "default"]) expect(await model(name, { where: "everywhere" }), name).toContain("❌ Nothing changed");
    expect(getSelectedModel()).toBe("claude-haiku-5-5");
    expect(isAutoMode()).toBe(false);
    // The last one goes back to what the bot has by itself.
    expect(tried()).toEqual([["claude", "claude-opus-5-5", undefined]]);
    test.ends = async () => undefined;
    expect(await model("claude-sonnet-5-5", { where: "everywhere" })).toContain("✅ Model set to");
    expect(getSelectedModel()).toBe("claude-sonnet-5-5");
  });
});

describe("/effort", () => {
  it("is tried with the model of the place", async () => {
    setChannelConfig(threadId, { settings: { threadModel: "claude-sonnet-5-5", localModel: false } });
    broken();
    expect(await slash("effort", { level: "max" })).toContain("❌ Nothing changed");
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", "max"]]);
    expect(settings()).not.toHaveProperty("effort");
    test.ends = async () => undefined;
    expect(await slash("effort", { level: "max" })).toContain("is **max** here");
    expect(settings()).toMatchObject({ effort: "max" });
  });

  it("is tried as the one that counts then, when it is taken away", async () => {
    setChannelConfig(channelId, { settings: { effort: "low" } });
    setChannelConfig(threadId, { settings: { effort: "max" } });
    await slash("effort", { level: "default" });
    expect(tried()).toEqual([["claude", "claude-opus-5-5", "low"]]);
  });

  it("is not tried where nothing changes: the server knows none, or takes the same for both", async () => {
    setChannelConfig(threadId, { settings: { localModel: "plain" } });
    await slash("effort", { level: "max" });
    setChannelConfig(threadId, { settings: { localModel: "host", effort: "high" } });
    await slash("effort", { level: "xhigh" });
    expect(test.asked).toEqual([]);
    expect(settings()).toMatchObject({ effort: "xhigh" });
  });

  it("for everywhere is tried with the bot's model and with the one of the place", async () => {
    setChannelConfig(threadId, { settings: { localModel: "host" } });
    broken();
    expect(await slash("effort", { level: "low", where: "everywhere" })).toContain("❌ Nothing changed");
    expect(tried()).toEqual([["claude", "claude-opus-5-5", "low"], ["host", "org/Flash", "low"]]);
    expect(getConfig("session_effort")).toBeFalsy();
    setChannelConfig(threadId, { settings: { localModel: "host", effort: "high" } });
    await slash("effort", { level: "low", where: "everywhere" });
    expect(tried()).toEqual([["claude", "claude-opus-5-5", "low"]]); // the place has its own
  });
});

describe("the model of a scheduled job", () => {
  const job = { sub: "add", name: "daily", schedule: "every 1h", message: "do it" };

  it("is tried where the job posts, and the job is not made or changed when it does not answer", async () => {
    setChannelConfig(channelId, { settings: { effort: "low" } });
    broken();
    expect(await slash("cron", { ...job, model: "claude-sonnet-5-5" }, { inThread: false })).toContain("❌ Nothing changed");
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", "low"]]);
    expect(jobs.list()).toEqual([]);

    test.ends = async () => undefined;
    await slash("cron", job, { inThread: false });
    expect(test.asked).toHaveLength(1); // none was named
    const { id } = jobs.list()[0]!;
    broken();
    expect(await slash("cron", { sub: "set-model", id, model: "claude-haiku-5-5" }, { inThread: false })).toContain("❌ Nothing changed");
    expect(jobs.get(id)!.payload).not.toMatchObject({ model: "claude-haiku-5-5" });

    // Somebody writes another text for it meanwhile.
    test.ends = async () => void jobs.update(id, { payload: { kind: "agentTurn", message: "do that" } });
    expect(await slash("cron", { sub: "set-model", id, model: "claude-haiku-5-5" }, { inThread: false })).not.toContain("❌");
    expect(jobs.get(id)!.payload).toEqual({ kind: "agentTurn", message: "do that", model: "claude-haiku-5-5" });
    test.ends = async () => void jobs.remove(id);
    expect(await slash("cron", { sub: "set-model", id, model: "claude-sonnet-5-5" }, { inThread: false })).toContain("Failed to update");
  });
});

describe("an app that sets both", () => {
  const here = () => ({ channelId: threadId, parentId: channelId });

  it("has them tried together, and gets neither or both", async () => {
    broken();
    expect(await setModelFor(here(), { model: "claude-sonnet-5-5", effort: "max" })).toEqual({
      problem: "Nothing changed: x · Claude did not pass a short test. There is no such model.", isRefused: true, canPass: false,
    });
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", "max"]]);
    expect(settings()).toEqual({});
    test.ends = async () => undefined;
    expect(await setModelFor(here(), { model: "claude-sonnet-5-5", effort: "max" })).toEqual({ model: "claude-sonnet-5-5", effort: "max", state: "next" });
    expect(test.asked).toHaveLength(2);
  });

  it("has an effort tried alone, also one that is taken away", async () => {
    await setModelFor(here(), { effort: "max" });
    await setModelFor(here(), { effort: "default" });
    expect(test.asked.map(([one]) => one!.effort)).toEqual(["max", undefined]);
    await setModelFor(here(), { model: "claude-sonnet-5-5", effort: "default" });
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", undefined]]);
  });
});

describe("two changes at a time", () => {
  it("count in the order they were typed, also when the first one takes longer", async () => {
    setChannelConfig(threadId, { settings: { effort: "low" } });
    for (const [where, now] of [[{}, () => settings().effort], [{ where: "everywhere" }, () => getConfig("session_effort")]] as const) {
      const { go } = slowFirst();
      const both = [slash("effort", { level: "max", ...where }), slash("effort", { level: "low", ...where })];
      go();
      await Promise.all(both);
      expect(now()).toBe("low");
    }
    setSelectedModel("claude-sonnet-5-5");
    const { go } = slowFirst();
    const both = [model("claude-haiku-5-5", { where: "everywhere" }), model("claude-sonnet-5-5", { where: "everywhere" })];
    go();
    await Promise.all(both);
    expect(getSelectedModel()).toBe("claude-sonnet-5-5");
  });

  it("are tried with each other: a model and an effort for the same thread", async () => {
    const { go } = slowFirst();
    const both = [model("claude-haiku-5-5"), slash("effort", { level: "max" })];
    go();
    await Promise.all(both);
    expect(test.asked.map(names)).toEqual([[["claude", "claude-haiku-5-5", undefined]], [["claude", "claude-haiku-5-5", "max"]]]);
    const app = setModelFor({ channelId: threadId, parentId: channelId }, { effort: "low" });
    await Promise.all([model("claude-sonnet-5-5"), app]);
    expect(tried()).toEqual([["claude", "claude-sonnet-5-5", "low"]]);
  });

  it("are tried again when the channel's effort has changed meanwhile", async () => {
    test.ends = async ([one]) => {
      if (!one!.effort) setChannelConfig(channelId, { settings: { effort: "max" } });
      return one!.effort ? { label: "**haiku**", reason: "Not that one.", canPass: false } : undefined;
    };
    expect(await model("claude-haiku-5-5")).toContain("Not that one.");
    expect(tried()).toEqual([["claude", "claude-haiku-5-5", "max"]]);
    expect(settings()).toEqual({});
  });
});

describe("conversations that are open elsewhere", () => {
  const haiku = { threadModel: "claude-haiku-5-5", localModel: false };
  /** The last test fails, the ones before pass. */
  const failWith = (id: string) => void (test.ends = async ([one]) => (one!.model === id ? { label: "**haiku**", reason: "Not that one.", canPass: false } : undefined));

  it("get the effort of their channel at once, so it is tried with their model as well", async () => {
    setChannelConfig(threadId, { settings: haiku });
    test.open = [{ channelId: threadId, parentId: channelId, destination: { provider: claude, model: "claude-haiku-5-5" } }, { channelId: "other", parentId: "elsewhere" }];
    failWith("claude-haiku-5-5");
    expect(await slash("effort", { level: "max" }, { inThread: false })).toBe(
      `❌ Nothing changed: **haiku** did not pass a short test. Not that one.\n-# <#${threadId}> is open and would get it too, beside a setting of its own.`,
    );
    expect(test.asked.map(names)).toEqual([[["claude", "claude-opus-5-5", "max"]], [["claude", "claude-haiku-5-5", "max"]]]);
    expect(settings(channelId)).toEqual({});
    expect(await slash("effort", { level: "max", where: "everywhere" }, { inThread: false })).toContain("Nothing changed");
    setChannelConfig(threadId, { settings: { ...haiku, effort: "low" } }); // now it has its own
    expect(await slash("effort", { level: "max" }, { inThread: false })).toContain("is **max** here");
  });

  it("get the model of their channel or of the bot, so it is tried with their effort as well", async () => {
    setChannelConfig(threadId, { settings: { effort: "max" } });
    test.open = [{ channelId: threadId, parentId: channelId }];
    for (const more of [{}, { where: "everywhere" }]) {
      test.asked = [];
      test.ends = async ([one]) => (one!.effort ? { label: "**haiku**", reason: "Not that one.", canPass: false } : undefined);
      expect(await model("claude-haiku-5-5", more, { inThread: false })).toContain(`<#${threadId}> is open`);
      expect(test.asked.map(names)).toEqual([[["claude", "claude-haiku-5-5", undefined]], [["claude", "claude-haiku-5-5", "max"]]]);
    }
    expect(settings(channelId)).toEqual({});
    setChannelConfig(threadId, { settings: { effort: "max", threadModel: "claude-sonnet-5-5", localModel: false } });
    for (const more of [{}, { where: "everywhere" }]) expect(await model("claude-haiku-5-5", more, { inThread: false })).toContain("✅");
  });

  it("have both tried: what runs there, and what was chosen for it since", async () => {
    setChannelConfig(threadId, { settings: haiku });
    const runs = { provider: claude, model: "claude-sonnet-5-5" };
    test.open = [{ channelId: threadId, parentId: channelId, destination: runs }];
    await slash("effort", { level: "max", where: "everywhere" }, { inThread: false });
    const both = [["claude", "claude-sonnet-5-5", "max"], ["claude", "claude-haiku-5-5", "max"]];
    expect(test.asked.map(names)).toEqual([[["claude", "claude-opus-5-5", "max"]], both]);
    test.asked = [];
    await slash("effort", { level: "low" }); // in that very thread
    expect(test.asked.map(names)).toEqual([[["claude", "claude-haiku-5-5", "low"]], [["claude", "claude-sonnet-5-5", "low"]]]);
  });

  it("do not stand in the way of a change that is none for them", async () => {
    setChannelConfig(threadId, { settings: { localModel: "keyed" } });
    test.open = [{ channelId: threadId, parentId: channelId, destination: { provider: claude, server: "keyed" } }];
    expect(await model("claude-haiku-5-5", {}, { inThread: false })).toContain("✅ New threads");
    expect(await slash("effort", { level: "low", where: "everywhere" }, { inThread: false })).not.toContain("❌");
    expect(test.asked.flat().map(({ server }) => server)).toEqual([undefined, undefined, undefined]);
  });
});

it("changes nothing to what only the operator may use, and does not spend their plan on a test", async () => {
  const stubs = [
    vi.spyOn(codex, "auth").mockReturnValue("plan"),
    vi.spyOn(codex, "isReady").mockReturnValue(true),
    vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no list today")),
  ];
  try {
    const by = { userId: FRIEND };
    const everywhere = { where: "everywhere" };
    expect(await model("codex/gpt-typo", everywhere, by)).toContain("❌ Nothing changed: Codex runs on the operator's own subscription");
    expect(getSelectedModel()).toBeFalsy();
    setChannelConfig(threadId, { settings: { threadModel: "codex/gpt-typo", localModel: false } });
    for (const where of [{}, everywhere]) expect(await slash("effort", { level: "low", ...where }, by)).toContain("operator's own subscription");
    expect(test.asked).toEqual([]);
    expect(settings()).not.toHaveProperty("effort");
    // One that is open below a channel of theirs is the operator's business, and does not stop them.
    test.open = [{ channelId: threadId, parentId: channelId }];
    expect(await slash("effort", { level: "low" }, { ...by, inThread: false })).toContain("is **low** here");
    expect(tried()).toEqual([["claude", "claude-opus-5-5", "low"]]);
    await slash("effort", { level: "max" });
    expect(tried()).toEqual([["codex", "codex/gpt-typo", "max"]]);
  } finally {
    for (const stub of stubs) stub.mockRestore();
  }
});

it("says what it waits for when that takes long", async () => {
  const { sayTrying } = await import("../../src/bot/model-check.js");
  vi.useFakeTimers();
  try {
    const said: string[] = [];
    let finish = (_: string) => {};
    const work = sayTrying({ editReply: async ({ content }: { content: string }) => void said.push(content) } as never, new Promise<string>((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(said).toEqual([expect.stringContaining("Nothing changes until it answers")]);
    finish("done");
    expect(await work).toBe("done");
  } finally {
    vi.useRealTimers();
  }
});
