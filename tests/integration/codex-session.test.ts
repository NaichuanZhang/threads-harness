// The real session and dispatch code against tests/fixtures/codex-app-server.mjs,
// which speaks Codex's protocol without a model.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChannelType, Collection, MessageType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/shared/paths.js", async (original) => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...((await original()) as object), DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-codex-")) };
});
// No Claude in this file: a call to it is a bug.
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...((await original()) as object),
  query: () => {
    throw new Error("asked Claude");
  },
}));

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ALLOWED_USER_IDS", FRIEND);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
const FIXTURE = path.resolve("tests/fixtures/codex-app-server.mjs");
vi.stubEnv("CODEX_BIN", FIXTURE);
vi.stubEnv("THREAD_AUTO_TITLE", "0");

const { DATA_DIR } = await import("../../src/shared/paths.js");
const { codexAuth } = await import("../../src/providers/codex/auth.js");
const { CODEX_HOME, CODEX_VERSION } = await import("../../src/providers/codex/install.js");
const { claude } = await import("../../src/providers/claude/index.js");
const { codex } = await import("../../src/providers/codex/index.js");
const { startupReport } = await import("../../src/providers/registry.js");
const { createBridgeMcpServer } = await import("../../src/sdk/bridge.js");
const { enableAutoMode, modelFamilyEmoji, planSessionModel, setModelRouterEnabled, shortModelName } = await import("../../src/shared/model-router.js");
const { parseModelPrefix, resolveThreadModelChoice } = await import("../../src/shared/thread-model.js");
const { mayScheduleJobs } = await import("../../src/shared/access.js");
const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { dispatchToSdkSession, handleMessage, setMessageClient } = await import("../../src/bot/messages.js");
const { handleInteraction, setCommandsCronService } = await import("../../src/bot/commands.js");
const { setCronService, setDiscordClient } = await import("../../src/agent/tools.js");
const { CronService } = await import("../../src/cron/service.js");
const { setTuning } = await import("../../src/sdk/tuning.js");
const { buildConversationView, buildDefaultsView } = await import("../../src/bot/model-show.js");
const { forkSettings } = await import("../../src/sdk/fork.js");
const session = await import("../../src/sdk/session.js");
const models = await import("../../src/shared/models.js");

const LOG = path.join(DATA_DIR, "codex.log");
vi.stubEnv("CODEX_LOG", LOG);
const login = (contents: object) => writeFileSync(path.join(CODEX_HOME, "auth.json"), JSON.stringify(contents));
const asked = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const askedFor = (method: string) => asked().filter((entry) => entry.method === method).map((entry) => entry.params);

let next = 0;
function thread(settings: Record<string, unknown> = { threadModel: "codex/gpt-test" }) {
  const id = `1000000000000001${String(next++).padStart(2, "0")}`;
  setChannelConfig(id, { settings });
  const sent: string[] = [];
  const target = {
    id,
    parentId: "100000000000000010",
    guildId: "100000000000000011",
    send: async (message: unknown) => {
      sent.push(typeof message === "string" ? message : ((message as { content?: string }).content ?? "[embed]"));
      return { edit: async () => {} };
    },
  };
  const say = (text: string, userId = OPERATOR) =>
    dispatchToSdkSession({
      target, replyTarget: target, text, userId, userName: "op", sessionThreadId: id, channelId: target.parentId,
      guildId: target.guildId, isDM: false, channelName: "general", attachmentNames: [],
    });
  const until = (pattern: RegExp) => vi.waitFor(() => expect(sent.join("\n")).toMatch(pattern), { timeout: 8000, interval: 20 });
  return { id, sent, say, until, target, settings: () => getChannelConfig(id)?.settings ?? {} };
}

beforeAll(async () => {
  await initDb();
  session.ensureSdkDirs();
  mkdirSync(CODEX_HOME, { recursive: true });
});
beforeEach(() => {
  vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "");
  login({ tokens: { access_token: "fake" } });
  writeFileSync(LOG, "");
});
afterAll(async () => {
  await session.stopAllSdkSessions();
  vi.unstubAllEnvs();
});

describe("a Codex thread", () => {
  it("answers, shows the plan instead of a price, and remembers whose conversation it is", async () => {
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    const seen = t.sent.join("\n");
    expect(seen).toContain("🟠 running on `gpt-test`");
    expect(seen).toContain("answer to [op]: hello");
    expect(seen).toMatch(/📊 gpt-test · .*plan 5h 7%/);
    expect(seen).not.toContain("$");
    expect(t.settings()).toMatchObject({ sdkSessionId: "thread-1", provider: "codex" });

    const [start] = askedFor("thread/start");
    expect(start).toMatchObject({ model: "gpt-test", approvalPolicy: "never" });
    expect(start.cwd).toContain(t.id);
    expect(start.developerInstructions).toContain("memory_search");
    expect(start.config.mcp_servers.discordclaw.omit_tools_from).toEqual(["deferred"]);
  });

  it("is shown the notes in the workspace, and none from the folders above it", async () => {
    // Codex looks for notes from the closest folder with one of these names in it
    // down to the session's. A checkout or a home folder in git must not be that.
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    const [start] = askedFor("thread/start");
    expect(start.config).toMatchObject({ project_root_markers: ["sessions"], project_doc_fallback_filenames: ["CLAUDE.md"], project_doc_max_bytes: 256 * 1024 });
    expect(path.dirname(session.SDK_SESSIONS_DIR)).toBe(session.SDK_WORKSPACE_DIR);
    expect(path.basename(session.SDK_SESSIONS_DIR)).toBe("sessions");
  });

  it("tells the servers that it starts where they are, because it does not by itself", async () => {
    const t = thread();
    const file = path.join(session.SDK_DIR, "servers.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { notes: { command: "true", env: { COLOUR: "blue" } } } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", file);
    try {
      await t.say("hello");
      await t.until(/📊/);
      const start = askedFor("thread/start").at(-1)!;
      expect(start.config.mcp_servers.notes.env).toEqual({ TH_PLACE: `discord:${t.id}`, COLOUR: "blue" });
    } finally {
      vi.stubEnv("DISCORDCLAW_CONFIG", "");
    }
  });

  it("is shown only its own notes where those above are for others too", async () => {
    // Codex takes all of the notes from that folder down, or only the session's own.
    const t = thread();
    const file = path.join(session.SDK_DIR, "contexts.json");
    writeFileSync(file, JSON.stringify({ contexts: { blue: { places: [`discord:${t.id}`] } } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", file);
    try {
      await t.say("hello");
      await t.until(/📊/);
    } finally {
      vi.stubEnv("DISCORDCLAW_CONFIG", undefined);
    }
    expect(askedFor("thread/start")[0]).toMatchObject({ config: { project_root_markers: [] } });
  });

  it("works in the channel's project, and is shown the notes of that folder only", async () => {
    const t = thread();
    const site = path.join(session.SDK_DIR, "website");
    mkdirSync(site, { recursive: true });
    const { settings } = getChannelConfig(t.id) ?? {};
    setChannelConfig(t.id, { settings: { ...settings, project: { dir: site } } });
    await t.say("hello");
    await t.until(/📊/);
    const [start] = askedFor("thread/start");
    expect(start).toMatchObject({ cwd: site, config: { project_root_markers: [] } });
  });

  it("is not shown notes from folders in a small question outside a conversation", async () => {
    const question = { system: "s", prompt: "p", answer: { name: "a", description: "d", schema: { type: "object" as const } }, timeoutMs: 5000, maxTokens: 10, maxRetries: 0 };
    await codex.ask(question).catch(() => {}); // the stand-in answers in plain text
    expect(askedFor("thread/start")).toEqual([expect.objectContaining({ ephemeral: true, config: { project_doc_max_bytes: 0 } })]);
  });

  it("is tried out with one question, which leaves no record and sees no notes", async () => {
    const { firstFailure } = await import("../../src/sdk/try-model.js");
    expect(await firstFailure([{ provider: codex, model: "codex/gpt-test", effort: "high" }])).toBeUndefined();
    const [start] = askedFor("thread/start");
    expect(start).toMatchObject({ model: "gpt-test", ephemeral: true, sandbox: "read-only", config: { project_doc_max_bytes: 0, mcp_servers: {} } });
    expect(start).not.toHaveProperty("developerInstructions");
    expect(askedFor("turn/start")).toEqual([expect.objectContaining({ effort: "high", input: [expect.objectContaining({ text: "Reply with the single word OK." })] })]);
  });

  it("is not tried out while a conversation runs on it", async () => {
    const { firstFailure, forgetWorking } = await import("../../src/sdk/try-model.js");
    forgetWorking();
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    expect(await firstFailure([{ provider: codex, model: "codex/gpt-test" }])).toBeUndefined();
    expect(askedFor("thread/start")).toHaveLength(1);
  });

  it("adds a message to the running turn, and starts a new one when that turn is just over", async () => {
    const t = thread();
    await t.say("please wait");
    await t.say("more");
    await t.until(/also \[op\]: more[\s\S]*📊/);
    expect(askedFor("turn/start")).toHaveLength(1);

    await t.say("wait again");
    await t.say("late one");
    await t.until(/answer to \[op\]: late one/);
    expect(askedFor("turn/start")).toHaveLength(3);
  });

  it("interrupts and carries on in the same conversation", async () => {
    const t = thread();
    await t.say("wait");
    await vi.waitFor(() => expect(askedFor("turn/start")).toHaveLength(1), { timeout: 8000 });
    expect(await session.interruptSdkSession(t.id)).toMatchObject({ ok: true });
    await t.say("next");
    await t.until(/answer to \[op\]: next/);
    expect(askedFor("thread/start")).toHaveLength(1);
  });

  it("is not taken for busy after an interrupt that came before Codex was up", async () => {
    const t = thread();
    await t.say("never mind");
    await vi.waitFor(() => expect(askedFor("process/start")).toHaveLength(1), { timeout: 8000, interval: 1 });
    // Codex says it is ready before it looks for a message, and by then there is none.
    expect(await session.interruptSdkSession(t.id)).toMatchObject({ dropped: 1 });
    await t.until(/running on `gpt-test`/);
    expect(session.isSdkSessionBusy(t.id)).toBe(false);
    expect(askedFor("turn/start")).toHaveLength(0);
    await t.say("next");
    await t.until(/answer to \[op\]: next/);
  });

  it("shrinks a full conversation before the next turn, out of sight", async () => {
    const t = thread();
    await t.say("fill it");
    await t.until(/fill it[\s\S]*📊/);
    expect(askedFor("thread/compact/start")).toHaveLength(0);
    await t.say("go on");
    await t.until(/answer to \[op\]: go on[\s\S]*📊/);
    expect(askedFor("thread/compact/start")).toHaveLength(1);
    const footers = t.sent.filter((line) => line.includes("📊"));
    expect(footers).toHaveLength(2);
    expect(footers.map((line) => line.includes("summarised 1×"))).toEqual([false, true]);
    // The first one too, although Codex tells its window only with that turn.
    for (const footer of footers) expect(footer).toMatch(/ · context \d+k? of \d+k? \(\d+%\) · summarises at 70%/);
  });

  it("leaves that to Codex when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is 0", async () => {
    vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "0");
    const t = thread();
    await t.say("fill it");
    await t.until(/fill it[\s\S]*📊/);
    await t.say("go on");
    await t.until(/answer to \[op\]: go on[\s\S]*📊/);
    expect(askedFor("thread/compact/start")).toHaveLength(0);
    await session.stopSdkSession(t.id); // it was started by a variable that is gone now
  });

  it("goes by a new /autocompact before the next turn, in the same process", async () => {
    const t = thread({ threadModel: "codex/gpt-test", compactAt: "95" });
    await t.say("fill it");
    await t.until(/fill it[\s\S]*📊/);
    await t.say("go on");
    await t.until(/answer to \[op\]: go on[\s\S]*summarises at 95%/);
    expect(askedFor("thread/compact/start")).toHaveLength(0);
    setTuning("compactAt", "60", { channelId: t.id });
    expect(await session.applySdkTuning()).toEqual({ updated: 1, reopened: 0, later: 0 });
    await t.say("fill more");
    await t.until(/fill more[\s\S]*📊/);
    await t.say("and on");
    await t.until(/answer to \[op\]: and on[\s\S]*summarises at 60%/);
    expect(askedFor("thread/compact/start")).toHaveLength(1);
    expect(askedFor("process/start")).toHaveLength(1);
  });

  it("keeps text with unusual line separators in one piece", async () => {
    const t = thread();
    await t.say("one\u2028two\u2029three");
    await t.until(/answer to \[op\]: one\u2028two\u2029three[\s\S]*📊/);
  });

  it("starts every Codex without the apps connected to the ChatGPT account", async () => {
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    await codex.listModels();
    await codex.fork("thread-1", DATA_DIR);
    const started = askedFor("process/start");
    expect(started).toHaveLength(3);
    for (const args of started) expect(args).toEqual(["app-server", "--disable", "apps", "--listen", "stdio://"]);
  });

  it("reports a failed turn and a crash", async () => {
    const t = thread();
    await t.say("fail");
    await t.until(/Turn ended with an error: No more plan/);
    await t.say("crash");
    await t.until(/SDK session error: Codex stopped \(code 3\)/);
  });

  it("resumes, and starts fresh when the conversation is gone", async () => {
    const t = thread({ threadModel: "codex/gpt-test", sdkSessionId: "old", provider: "codex" });
    await t.say("hi");
    await t.until(/📊/);
    expect(askedFor("thread/resume")[0]).toMatchObject({ threadId: "old", excludeTurns: true });

    const lost = thread({ threadModel: "codex/gpt-test", sdkSessionId: "gone", provider: "codex" });
    await lost.say("still there?");
    await lost.until(/couldn't resume[\s\S]*answer to \[op\]: still there\?/);
  });
});

describe("/effort and /cache with Codex", () => {
  const efforts = () => askedFor("turn/start").map((params) => params.effort);
  const turn = async (t: ReturnType<typeof thread>, text: string) => {
    await t.say(text);
    await t.until(new RegExp(`answer to \\[op\\]: ${text}[\\s\\S]*📊`));
  };

  it("changes the effort of an open conversation, and clearing it goes back to the model's own", async () => {
    const t = thread();
    await turn(t, "one");
    setTuning("effort", "high", { channelId: t.id });
    expect(await session.applySdkTuning()).toEqual({ updated: 1, reopened: 0, later: 0 });
    await turn(t, "two");
    setTuning("effort", undefined, { channelId: t.id });
    expect(await session.applySdkTuning()).toMatchObject({ updated: 1 });
    await turn(t, "three");
    expect(efforts()).toEqual([undefined, "high", "low"]);
    expect(askedFor("thread/start")).toHaveLength(1);
  });

  it("starts with the effort that is set", async () => {
    const t = thread({ threadModel: "codex/gpt-test", effort: "max" });
    await turn(t, "hello");
    expect(efforts()).toEqual(["max"]);
  });

  it("does not bring back an effort that was cleared while the conversation was closed", async () => {
    await turn(thread({ sdkSessionId: "deep", provider: "codex" }), "hello");
    expect(efforts()).toEqual(["low"]);
  });

  it("leaves Codex alone when only the cache time changes", async () => {
    const t = thread();
    await turn(t, "hello");
    setTuning("cache", "1h", { channelId: t.id });
    expect(await session.applySdkTuning()).toEqual({ updated: 0, reopened: 0, later: 0 });
  });
});

describe("/model show for a Codex conversation", () => {
  const show = (id: string) => {
    const { fields = [] } = buildConversationView(id, null).toJSON();
    return Object.fromEntries(fields.map(({ name, value }) => [name, value]));
  };

  it("shows the running model, the plan, and what Codex has no setting for", async () => {
    const t = thread({ threadModel: "codex/default" });
    await t.say("hello");
    await t.until(/📊/);
    expect(show(t.id)).toEqual({
      Model: "🟠 `gpt-test · Codex`\nrunning now",
      Effort: "**the model's own default**\nnothing set",
      "Cache time": "not used by Codex",
      Cost: "**plan 5h 7%**\nused by the whole account",
      "Summarised at": expect.stringMatching(/^\*\*70% of 1k \(700 tokens\)\*\*\nnothing set\n\d+ in use$/),
    });
    login({ OPENAI_API_KEY: "fake" });
    expect(show(t.id).Cost).toBe("Codex does not report it");
  });

  it("knows the conversation stays with Codex, also while the router is on", () => {
    const t = thread({ sdkSessionId: "a", provider: "codex" });
    const stays = "`own choice · Codex`\nnot running · this conversation is with Codex";
    expect(show(t.id).Model).toBe(stays);
    enableAutoMode();
    try {
      expect(show(t.id).Model).toBe(stays);
      expect(show(thread({}).id).Model).toContain("picked by the router");
    } finally {
      setModelRouterEnabled(false);
    }
  });
});

describe("when Codex will not start", () => {
  it.each([
    ["an ordinary thread", {}],
    ["a thread set to Codex", { threadModel: "codex/gpt-test" }],
  ])("keeps the conversation of %s, and does not hand the message to Claude", async (_name, settings) => {
    const t = thread({ sdkSessionId: "old", provider: "codex", ...settings });
    vi.stubEnv("CODEX_BIN", "/nonexistent/codex");
    try {
      await t.say("hello");
      await t.until(/SDK session error: Codex is not installed or not signed in/);
    } finally {
      vi.stubEnv("CODEX_BIN", FIXTURE);
    }
    expect(t.sent.join("\n")).not.toContain("starting a fresh one");
    expect(t.settings()).toMatchObject({ sdkSessionId: "old", provider: "codex" });
    await vi.waitFor(() => expect(session.hasLiveSdkSession(t.id)).toBe(false));
    await t.say("again");
    await t.until(/answer to \[op\]: again/);
    expect(askedFor("thread/resume")[0]).toMatchObject({ threadId: "old" });
  });

  it("stays with Codex when the conversation itself is gone", async () => {
    const t = thread({ sdkSessionId: "gone", provider: "codex" });
    await t.say("still there?");
    await t.until(/couldn't resume[\s\S]*answer to \[op\]: still there\?/);
  });

  it("is told once when its instructions changed since the last start", async () => {
    // Codex goes on with those the conversation started with, whatever a resume passes.
    const told = () => askedFor("thread/inject_items");
    const t = thread();
    const visit = async (text: string) => {
      await t.say(text);
      await t.until(new RegExp(`answer to \\[op\\]: ${text}[\\s\\S]*📊`));
      await session.stopSdkSession(t.id);
    };
    await visit("one");
    await visit("two");
    expect(told()).toEqual([]);

    setChannelConfig(t.id, { systemPrompt: "Answer in French." });
    await visit("three");
    await visit("four");
    expect(told()).toEqual([{
      threadId: "thread-1",
      items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: expect.stringContaining("Answer in French.") }] }],
    }]);
  });

  it("is told at the next start when that failed", async () => {
    const told = () => askedFor("thread/inject_items").length;
    const t = thread();
    const visit = async (text: string) => {
      await t.say(text);
      await t.until(new RegExp(`answer to \\[op\\]: ${text}[\\s\\S]*📊`));
      await session.stopSdkSession(t.id);
    };
    await visit("one");
    setChannelConfig(t.id, { systemPrompt: "Answer in French." });
    vi.stubEnv("CODEX_REFUSES_ITEMS", "1");
    try { await visit("two"); } finally { vi.stubEnv("CODEX_REFUSES_ITEMS", ""); }
    expect(told()).toBe(1); // and the conversation went on
    await visit("three");
    expect(told()).toBe(2);
    await visit("four");
    expect(told()).toBe(2);
  });

  it("is told that it is a fork", async () => {
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    const origin = { channelId: t.id, parentId: t.target.parentId, midTurn: false };
    const fork = thread(forkSettings(t.settings(), await codex.fork("thread-1", "/tmp"), origin));
    await fork.say("and here?");
    await fork.until(/answer to/);
    const [{ threadId, items }] = askedFor("thread/inject_items");
    expect(threadId).toBe("thread-1-copy");
    expect(items[0].content[0].text).toContain("## This thread is a fork");
    expect(items[0].content[0].text).toContain(`wired directly to Discord channel ${fork.id}`);
  });

  it("cleans up after a crash", async () => {
    const folders = () => readdirSync(tmpdir()).filter((name) => /^harness-[A-Za-z0-9]{6}$/.test(name));
    const before = new Set(folders());
    const t = thread();
    await t.say("hello");
    await t.until(/📊/);
    const [own] = askedFor("thread/start").map((p) => path.basename(path.dirname(p.config.mcp_servers.discordclaw.args.at(-1))));
    expect(before.has(own)).toBe(false);
    expect(folders()).toContain(own);
    await t.say("crash");
    await t.until(/Codex stopped/);
    await vi.waitFor(() => expect(folders()).not.toContain(own));
  });
});

describe("the version of a copy named in CODEX_BIN", () => {
  afterEach(() => vi.stubEnv("CODEX_SAYS_VERSION", ""));

  it.each([
    ["is fine when it is the expected one", `codex-cli ${CODEX_VERSION}`, []],
    ["is mentioned when it is another one", "codex-cli 0.1.0", [expect.stringMatching(`CODEX_BIN is Codex 0\\.1\\.0,.*expects ${CODEX_VERSION}`)]],
    ["is mentioned when it is a preview", `codex-cli ${CODEX_VERSION}-alpha.1`, [expect.stringContaining(`${CODEX_VERSION}-alpha.1`)]],
    ["is mentioned when it cannot be read", "no idea", [expect.stringContaining("unknown version")]],
  ])("%s", (_name, says, warnings) => {
    vi.stubEnv("CODEX_SAYS_VERSION", says);
    expect(codex.status()).toEqual({ summary: "your ChatGPT plan", warnings });
  });
});

describe("the log at the start", () => {
  beforeEach(() => vi.stubEnv("CODEX_SAYS_VERSION", `codex-cli ${CODEX_VERSION}`));
  afterEach(() => {
    vi.stubEnv("CODEX_SAYS_VERSION", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  });

  it("does not ask for a Claude key on a bot that runs on Codex alone", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(startupReport()).toEqual({
      summaries: ["Claude: no API key, proxy or cloud account", "Codex: your ChatGPT plan"],
      warnings: [],
    });
  });

  it("says what is missing while nothing can answer", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    login({});
    expect(startupReport().warnings).toEqual([
      expect.stringContaining("Claude needs an API key"),
      expect.stringContaining("Codex is installed but not signed in"),
    ]);
  });

  it("mentions a Codex nobody signed in to, also next to Claude", () => {
    login({});
    expect(startupReport().warnings).toEqual([expect.stringContaining("Codex is installed but not signed in")]);
  });
});

describe("which agent a thread uses", () => {
  it("keeps an existing conversation with its agent when the bot-wide model changes", () => {
    const older = thread({ sdkSessionId: "a" });
    const newer = thread({ sdkSessionId: "b", provider: "codex" });
    const fresh = thread({});
    models.setSelectedModel("codex/gpt-test");
    try {
      expect([older, newer, fresh].map((t) => session.plannedProvider(t.id).id)).toEqual(["claude", "codex", "codex"]);
      expect(models.resolveModelFor(claude)).toMatch(/^claude-/);
    } finally {
      models.clearSelectedModel();
    }
    expect([newer, fresh].map((t) => session.plannedProvider(t.id).id)).toEqual(["codex", "claude"]);
  });

  it("does not let one job's model cost a thread its conversation", () => {
    const existing = thread({ sdkSessionId: "a" });
    expect(session.plannedProvider(existing.id, null, "codex/gpt-test").id).toBe("claude");
    expect(session.plannedProvider(thread({}).id, null, "codex/gpt-test").id).toBe("codex");
    expect(session.plannedProvider(thread({ sdkSessionId: "a", threadModel: "codex/gpt-test" }).id).id).toBe("codex");
  });

  it("says so when a thread is moved to the other agent, and puts the old conversation aside", async () => {
    const t = thread({ threadModel: "codex/gpt-test", sdkSessionId: "claude-conversation" });
    await t.say("hello");
    await t.until(/🔀 Codex takes over[\s\S]*answer to/);
    expect(askedFor("thread/resume")).toHaveLength(0);
    expect(t.settings()).toMatchObject({ provider: "codex", otherConversations: [{ sdkSessionId: "claude-conversation" }] });
  });

  it("falls back to Claude when Codex is gone, and to Codex when there is no Claude", () => {
    expect(codexAuth()).toBe("plan");
    expect(models.knownModelIds()).toContain("codex/default");
    expect(models.defaultModel()).toMatch(/^claude-/);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(models.defaultModel()).toBe("codex/default");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    login({});
    expect(models.resolveModel("codex/gpt-test")).toMatch(/^claude-/);
    expect(models.knownModelIds()).not.toContain("codex/default");
  });
});

describe("which model a session gets", () => {
  afterEach(() => models.clearSelectedModel());

  it("is the job's, then the thread's, then the operator's default, then whatever suits the provider", () => {
    vi.stubEnv("SDK_ANTHROPIC_MODEL", "claude-haiku-5-5");
    models.setSelectedModel("codex/default");
    try {
      expect(models.resolveSessionModelFor(codex, [undefined, "codex/gpt-mini"])).toBe("codex/gpt-mini");
      expect(models.resolveSessionModelFor(codex, ["codex/gpt-job", "codex/gpt-mini"])).toBe("codex/gpt-job");
      expect(models.resolveSessionModelFor(codex, ["claude-opus-5-5", undefined])).toBe("codex/default");
      expect(models.resolveSessionModelFor(claude, [undefined, undefined])).toBe("claude-haiku-5-5");
    } finally {
      vi.stubEnv("SDK_ANTHROPIC_MODEL", "");
    }
  });

  describe("with an SDK_ANTHROPIC_MODEL the model list does not have", () => {
    const PIN = "claude-opus-9-preview";
    const fieldOf = (view: ReturnType<typeof buildConversationView>, name: string) =>
      view.toJSON().fields?.find((field) => field.name === name)?.value;

    beforeEach(async () => {
      vi.stubEnv("SDK_ANTHROPIC_MODEL", PIN);
      vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "claude-opus-5-5" }]);
      vi.spyOn(codex, "listModels").mockResolvedValue([{ id: "codex/default" }]);
      await models.listModels({ force: true });
    });
    afterEach(() => {
      vi.stubEnv("SDK_ANTHROPIC_MODEL", "");
      vi.restoreAllMocks();
      models.invalidateModelCache();
    });

    it.each([
      ["nothing is chosen", undefined],
      ["the bot-wide choice is a Codex model", "codex/default"],
    ])("starts a Claude thread on it as written while %s, and /model show agrees", async (_name, botWide) => {
      if (botWide) models.setSelectedModel(botWide);
      const start = vi.spyOn(claude, "start").mockImplementation(() => {
        throw new Error("no Claude in this test");
      });
      const t = thread({ sdkSessionId: "a", provider: "claude" });
      expect(fieldOf(buildConversationView(t.id, null), "Model")).toContain("`opus-9-preview · Claude`");
      await t.say("hello");
      await t.until(/no Claude in this test/);
      expect(start.mock.calls[0][0].model).toBe(PIN);
    });

    it("also while the bot-wide choice is Codex and Codex is signed out", async () => {
      models.setSelectedModel("codex/default");
      login({});
      const t = thread({});
      expect(session.plannedProvider(t.id)).toBe(claude);
      expect(models.resolveSessionModelFor(claude, [undefined])).toBe(PIN);
      expect(fieldOf(buildConversationView(t.id, null), "Model")).toContain("`opus-9-preview · Claude`");
      const defaults = buildDefaultsView(t.id, await models.listModels());
      expect(fieldOf(defaults, "Model")).toContain("`opus-9-preview · Claude`");
      expect(fieldOf(defaults, "Cron jobs")).toContain("`opus-9-preview · Claude`");
      expect(defaults.toJSON().description).not.toContain("claude-opus-5-5");
    });

    it("yields to a job's, a thread's and a saved Claude model", () => {
      expect(models.resolveSessionModelFor(claude, ["claude-opus-5-5", undefined])).toBe("claude-opus-5-5");
      expect(models.resolveSessionModelFor(claude, [undefined, "claude-opus-5-5"])).toBe("claude-opus-5-5");
      expect(models.resolveSessionModelFor(claude, ["codex/gpt-test", undefined])).toBe(PIN);
      models.setSelectedModel("claude-opus-5-5");
      expect(models.resolveSessionModelFor(claude, [undefined])).toBe("claude-opus-5-5");
    });
  });

  it("starts a job in a pinned thread on the thread's model", async () => {
    const t = thread({ threadModel: "codex/gpt-mini" });
    session.submitToSdkSession(t.target, { text: "job", userId: OPERATOR, userName: "cron" });
    await t.until(/📊/);
    expect(askedFor("thread/start")[0]).toMatchObject({ model: "gpt-mini" });
  });
});

describe("model lists of several providers", () => {
  beforeEach(() => models.invalidateModelCache());
  afterEach(() => {
    vi.restoreAllMocks();
    models.invalidateModelCache();
  });

  it("keeps one's when the other fails, and does not ask that one again at once", async () => {
    vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "claude-opus-9" }]);
    const failing = vi.spyOn(codex, "listModels").mockRejectedValue(new Error("down"));
    expect(await models.listModels()).toMatchObject({ source: "fallback", models: [{ id: "claude-opus-9" }, { id: "codex/default" }] });
    await models.listModels();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(models.listedModelIds(claude)).toEqual(["claude-opus-9"]);
    expect(models.resolveModel("claude-opus-4-1")).toBe("claude-opus-9");
    expect(models.resolveModel("codex/gpt-new")).toBe("codex/gpt-new");
  });

  it.each(["initialize", "model/list"])("does not wait long for a Codex that hangs at %s", async (method) => {
    vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "claude-opus-9" }]);
    vi.stubEnv("CODEX_HANGS_AT", method);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const listing = models.listModels({ force: true });
      // Real time: the process has to start and get the question first.
      while (askedFor(method).length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await Promise.race([listing, new Promise((resolve) => setImmediate(resolve, "still waiting"))])).toMatchObject({
        source: "fallback",
        models: [{ id: "claude-opus-9" }, { id: "codex/default" }],
      });
    } finally {
      vi.useRealTimers();
      vi.stubEnv("CODEX_HANGS_AT", "");
    }
  });

  it("keeps Codex's where Claude has nobody to ask, as at a cloud provider", async () => {
    vi.spyOn(claude, "listModels").mockResolvedValue(undefined);
    const listing = vi.spyOn(codex, "listModels").mockResolvedValue([{ id: "codex/default" }, { id: "codex/gpt-6.1-sol" }]);
    await models.listModels();
    await models.listModels();
    expect(listing).toHaveBeenCalledTimes(1);
    expect(models.knownModelIds()).toContain("codex/gpt-6.1-sol");
  });
});

describe("choosing a Codex model", () => {
  const ids = ["claude-opus-5-5", "codex/default", "codex/gpt-6.1-sol"];

  it("understands an agent's name, a full id and a short one", () => {
    const pick = (text: string) => resolveThreadModelChoice(parseModelPrefix(text)!.token, ids);
    expect(pick("[codex] hi")).toEqual({ kind: "model", id: "codex/default" });
    expect(pick("[claude] hi")).toEqual({ kind: "model", id: models.resolveModelFor(claude) });
    expect(pick("[codex/gpt-6.1-sol] hi")).toEqual({ kind: "model", id: "codex/gpt-6.1-sol" });
    expect(pick("[gpt-6.1] hi")).toEqual({ kind: "model", id: "codex/gpt-6.1-sol" });
    login({});
    expect(pick("[codex] hi")).toBeUndefined();
  });

  it("goes to Codex for every codex/ id, in the list or not", () => {
    const pick = (text: string) => resolveThreadModelChoice(parseModelPrefix(text)!.token, ids);
    expect(pick("[codex/gpt-new] hi")).toEqual({ kind: "model", id: "codex/gpt-new" });
    expect(pick("[Codex/gpt-new] hi")).toEqual({ kind: "model", id: "codex/gpt-new" });
    expect(pick("[codex/] hi")).toEqual({ kind: "model", id: "codex/default" });
    expect(pick("[gpt-new] hi")).toBeUndefined();
    login({});
    expect(pick("[codex/gpt-new] hi")).toBeUndefined();
  });

  /** Say something in a channel, where it opens a thread. */
  async function post(content: string) {
    setMessageClient({ user: { id: "bot1" } } as never);
    const opened = thread({});
    const startThread = vi.fn(async ({ name }: { name: string }) => Object.assign(opened.target, { name }));
    const replies: string[] = [];
    await handleMessage({
      id: "m1", type: MessageType.Default, system: false, content, embeds: [], guildId: "g1", channelId: "chan1",
      channel: { id: "chan1", name: "general", type: ChannelType.GuildText, isDMBased: () => false, isThread: () => false, sendTyping: async () => {} },
      author: { id: OPERATOR, bot: false, tag: "op", username: "op", displayName: "op" },
      flags: { has: () => false }, attachments: new Collection(), mentions: { has: () => true },
      startThread, react: async () => {}, reply: async (text: string) => void replies.push(text),
    } as never);
    return { ...opened, startThread, replies };
  }

  it.each(["[codex] hi", "[Codex/gpt-6.1-sol] hi", "[codex]"])("says so when Codex is not set up, and sends %s to nobody", async (content) => {
    login({});
    const claudeStart = vi.spyOn(claude, "start");
    const { replies, startThread } = await post(content);
    expect(replies).toEqual([expect.stringMatching(/Codex is not set up[\s\S]*npm run codex:setup/)]);
    expect(startThread).not.toHaveBeenCalled();
    expect(claudeStart).not.toHaveBeenCalled();
    claudeStart.mockRestore();
  });

  describe("while Codex does not give its model list", () => {
    beforeEach(() => {
      models.invalidateModelCache();
      vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "claude-opus-5-5" }]);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      models.invalidateModelCache();
    });

    it.each(["[gpt-6.1-sol] hi", "[codex/gpt-6.1-sol] hi"])("goes by its last one for %s, and asks for a new one", async (content) => {
      const listing = vi.spyOn(codex, "listModels").mockResolvedValue([{ id: "codex/default" }, { id: "codex/gpt-6.1-sol" }]);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60 * 60_000);
      await models.listModels();
      clock.mockRestore();
      expect(models.listedModelIds(codex)).toBeUndefined();
      listing.mockClear().mockRejectedValue(new Error("no answer"));

      const t = await post(content);
      expect(listing).toHaveBeenCalledTimes(1);
      expect(t.settings()).toMatchObject({ threadModel: "codex/gpt-6.1-sol" });
      await t.until(/answer to \[op\]: hi/);
      expect(askedFor("thread/start")[0]).toMatchObject({ model: "gpt-6.1-sol" });
    });

    it("needs none for a codex/ id", async () => {
      const listing = vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no answer"));
      const t = await post("[codex/gpt-6.1-sol] hi");
      expect(listing).toHaveBeenCalledTimes(1);
      await t.until(/answer to \[op\]: hi/);
      expect(askedFor("thread/start")[0]).toMatchObject({ model: "gpt-6.1-sol" });
    });
  });

  it("has its own mark and a short name", () => {
    expect(modelFamilyEmoji("codex/gpt-6.1-sol")).toBe("🟠");
    expect(shortModelName("codex/gpt-6.1-sol")).toBe("gpt-6.1-sol");
    expect(shortModelName("codex/default")).toBe("codex/default");
  });

  it("is left alone by the router", async () => {
    const plan = await planSessionModel({ text: "use a smarter model", channelId: "1", hasLiveSession: true, provider: "codex" });
    expect(plan).toEqual({ action: "skip", reason: "other_provider" });
  });
});

describe("a personal ChatGPT plan", () => {
  it("serves only the operator", async () => {
    const t = thread();
    await t.say("hi", FRIEND);
    await t.until(/only they can use it/);
    expect(asked()).toEqual([]);
  });

  it("also when a message does not come through the channel", async () => {
    const t = thread();
    await t.say("wait");
    await vi.waitFor(() => expect(askedFor("turn/start")).toHaveLength(1), { timeout: 8000 });
    // The way a subagent steer or a browser note arrives.
    session.submitToSdkSession(t.target, { text: "do this", userId: FRIEND, userName: "friend" });
    await t.until(/only they can use it/);
    expect(askedFor("turn/steer")).toHaveLength(0);

    const quiet = thread();
    session.submitToSdkSession(quiet.target, { text: "do this", userId: FRIEND, userName: "friend" });
    await quiet.until(/only they can use it/);
    expect(session.hasLiveSdkSession(quiet.id)).toBe(false);
  });

  it("keeps others from sending a follow-up there from a Claude thread", async () => {
    const server = (mayRunIn: () => boolean) => createBridgeMcpServer({ channelId: "1", mayRunIn }).instance;
    const [theirs, ours] = InMemoryTransport.createLinkedPair();
    await server(() => false).connect(theirs);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(ours);
    const result = await client.callTool({ name: "schedule_followup", arguments: { delay_seconds: 60, instructions: "x", channel_id: "2" } });
    const answer = JSON.stringify(result.content);
    expect(answer).toContain("Not scheduled");
    // The other channel's agent may just as well not be set up.
    expect(answer).not.toContain("subscription");
    await client.close();
  });

  it("keeps others from scheduling jobs", () => {
    expect([OPERATOR, FRIEND].map((id) => mayScheduleJobs(id))).toEqual([true, false]);
    login({ OPENAI_API_KEY: "fake" });
    expect(mayScheduleJobs(FRIEND)).toBe(true);
    // Claude not set up at all is not a subscription to protect.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(mayScheduleJobs(FRIEND)).toBe(true);
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  });

  it("is not what the others are told about Claude while that is not set up", async () => {
    login({ OPENAI_API_KEY: "fake" });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    try {
      const t = thread({ threadModel: "claude-opus-5-5" });
      await t.say("hi", FRIEND);
      await t.until(/Claude is not set up on this bot/);
      expect(t.sent.join("\n")).not.toMatch(/subscription|plan/);
    } finally {
      vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    }
  });

  it("does not apply to an API key", async () => {
    login({ OPENAI_API_KEY: "fake" });
    expect(codexAuth()).toBe("api");
    const t = thread();
    await t.say("hi", FRIEND);
    await t.until(/📊/);
    expect(t.sent.join("\n")).not.toMatch(/plan|\$/);
  });
});

describe("scheduled jobs while Codex has an API key and Claude is not set up", () => {
  const jobs = new CronService();
  const NOT_SET_UP = "Claude is not set up on this bot.";
  const ran = vi.fn(async (_message: string, _model?: string, _job?: { userId?: string }) => "ok");
  const job = (channelId: string, changes: object = {}) =>
    jobs.add({
      name: "j", enabled: false, schedule: { type: "every", intervalMs: 3_600_000 },
      payload: { kind: "agentTurn", message: "do it" }, delivery: { channelId }, ...changes,
    });

  async function cron(subcommand: string, channelId: string, userId: string, options: Record<string, unknown> = {}): Promise<string> {
    let reply = "";
    const get = (name: string) => options[name] ?? null;
    const answer = async ({ content }: { content: string }) => void (reply = content);
    const no = () => false;
    await handleInteraction({
      commandName: "cron", user: { id: userId }, channelId, options: { getSubcommand: () => subcommand, getString: get, getChannel: get },
      isAutocomplete: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isRepliable: () => true, isChatInputCommand: () => true,
      deferReply: async () => {}, reply: answer, editReply: answer,
    } as never);
    return reply;
  }
  const NEW = { name: "n", schedule: "every 1h", message: "do it" };

  beforeAll(() => {
    jobs.setExecuteAgentTurn(ran);
    setCommandsCronService(jobs);
    setCronService(jobs);
    setDiscordClient({});
  });
  beforeEach(() => {
    login({ OPENAI_API_KEY: "fake" });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    models.invalidateModelCache();
    ran.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    models.invalidateModelCache();
    for (const { id } of jobs.list()) jobs.remove(id);
  });

  it("does not let others add one in a Claude thread, typed there or named", async () => {
    const { id } = thread({ threadModel: "claude-opus-5-5" });
    expect(await cron("add", id, FRIEND, NEW)).toBe(NOT_SET_UP);
    expect(await cron("add", thread().id, FRIEND, { ...NEW, channel: { id } })).toBe(NOT_SET_UP);
    expect(jobs.list()).toEqual([]);
    expect(await cron("add", id, OPERATOR, NEW)).toContain("created");
  });

  it("does not let others switch on, run or change one there", async () => {
    const { id } = job(thread({ threadModel: "claude-opus-5-5" }).id);
    for (const subcommand of ["enable", "run", "set-model"]) {
      expect(await cron(subcommand, "1", FRIEND, { id, model: "codex/default" })).toBe(NOT_SET_UP);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(jobs.get(id)).toMatchObject({ enabled: false, payload: { kind: "agentTurn", message: "do it" } });
    expect(await cron("enable", "1", OPERATOR, { id })).toContain("enabled");
    expect(await cron("run", "1", OPERATOR, { id })).toContain("executed");
  });

  it("goes by the job's model too, also while the model list cannot be read", async () => {
    vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no answer"));
    const channelId = "100000000000000077";
    const model = "claude-opus-5-5";
    expect(await cron("add", channelId, FRIEND, { ...NEW, model })).toBe(NOT_SET_UP);
    const plain = job(channelId);
    expect(await cron("set-model", "1", FRIEND, { id: plain.id, model })).toBe(NOT_SET_UP);
    expect(jobs.get(plain.id)?.payload).not.toHaveProperty("model");
    expect(await cron("run", "1", FRIEND, { id: job(channelId, { payload: { kind: "agentTurn", message: "x", model } }).id })).toBe(NOT_SET_UP);
  });

  it("tells the operator when a job runs as somebody who may not use the agent", async () => {
    vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no answer")); // So any Claude model is accepted.
    const model = "claude-opus-5-5";
    const theirs = (changes: object = {}) =>
      job("100000000000000078", { delivery: { channelId: "100000000000000078", mentionUser: FRIEND }, ...changes });
    const plain = theirs();
    const refusal = await cron("set-model", "1", OPERATOR, { id: plain.id, model });
    expect(refusal).toContain(`runs as <@${FRIEND}>`);
    expect(refusal).toContain("Claude");
    expect(jobs.get(plain.id)?.payload).not.toHaveProperty("model");

    const pinned = theirs({ payload: { kind: "agentTurn", message: "x", model } });
    for (const subcommand of ["enable", "run"]) {
      expect(await cron(subcommand, "1", OPERATOR, { id: pinned.id })).toContain(`runs as <@${FRIEND}>`);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(jobs.get(pinned.id)?.enabled).toBe(false);
    // Their own agent is no problem.
    expect(await cron("enable", "1", OPERATOR, { id: plain.id })).toContain("enabled");
  });

  it("lets others use jobs that Codex runs, or no agent at all", async () => {
    const added = await cron("add", thread().id, FRIEND, NEW);
    expect(added).toMatch(/created[\s\S]*Each run gets its own thread and session\./);
    expect(added).not.toContain("Claude");
    const text = job(thread({ threadModel: "claude-opus-5-5" }).id, { payload: { kind: "systemEvent", text: "tea" } });
    expect(await cron("enable", "1", FRIEND, { id: text.id })).toContain("enabled");
  });

  it("runs a job as the person who added it, so a thread that changes later is no way in", async () => {
    const start = vi.spyOn(claude, "start");
    const t = thread({ threadModel: "claude-opus-5-5", localModel: true });
    expect(await cron("add", t.id, FRIEND, NEW)).toContain("created");
    setChannelConfig(t.id, { settings: { ...t.settings(), localModel: false } });
    await jobs.forceRun(jobs.list()[0].id);
    const [text, , { userId = OPERATOR } = {}] = ran.mock.calls[0];
    session.submitToSdkSession(t.target, { text, userId, userName: "cron" });
    await t.until(/Claude is not set up on this bot/);
    expect(start).not.toHaveBeenCalled();
  });

  it("runs a follow-up as the person whose session asked for it", async () => {
    const [theirs, ours] = InMemoryTransport.createLinkedPair();
    await createBridgeMcpServer({ channelId: "1", getUserId: () => FRIEND }).instance.connect(theirs);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(ours);
    await client.callTool({ name: "schedule_followup", arguments: { delay_seconds: 60, instructions: "x" } });
    await client.close();
    await jobs.forceRun(jobs.list()[0].id);
    expect(ran.mock.calls[0][2]).toMatchObject({ channelId: "1", userId: FRIEND });
  });
});
