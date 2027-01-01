// Changing the model of a conversation that is there: `/model set` through the real
// commands and sessions. Codex is tests/fixtures/codex-app-server.mjs; of Claude only
// the Agent SDK's query() is a stand-in.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ChannelType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => undefined }));
vi.mock("../../src/shared/paths.js", async (original) => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...((await original()) as object), DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-switch-")) };
});

/** Every Claude that was started: what it was given, and the models it was switched to. */
interface Child {
  options: { resume?: string; env: Record<string, string>; effort?: string };
  prompts: string[];
  models: string[];
}
const { children, claudeState, totals } = vi.hoisted(() => ({
  children: [] as Child[],
  claudeState: {
    refuses: "",
    finish: () => {},
    /** What it waits for before it takes a model, begins with a message it was given early, and ends. */
    slow: {} as { model?: Promise<void>; next?: Promise<void>; end?: Promise<void> },
  },
  /** What each conversation cost so far: a resumed one goes on counting. */
  totals: new Map<string, number>(),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...((await original()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string }; uuid: string }>; options: any }) => {
    const child: Child = { options, prompts: [], models: [] };
    children.push(child);
    const base = { session_id: options.resume ?? `claude-${children.length}`, parent_tool_use_id: null };
    let model = options.env.ANTHROPIC_MODEL;
    const incoming = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      let early: ReturnType<typeof incoming.next> | undefined;
      for (;;) {
        const { value, done } = await (early ?? incoming.next());
        if (early && !done) await claudeState.slow.next;
        early = undefined;
        if (done || options.abortController.signal.aborted) break;
        if (options.resume === "gone") {
          yield { type: "result", subtype: "error_during_execution", is_error: true, ...base, errors: ["No conversation found"] };
          throw new Error("No conversation found");
        }
        const { message, uuid } = value;
        child.prompts.push(message.content);
        const asked = model;
        yield { type: "system", subtype: "init", ...base, model, tools: [], capabilities: [] };
        yield { type: "user", ...base, message, uuid, isReplay: true };
        const say = (text: string) => ({ type: "assistant", ...base, message: { model: asked, content: [{ type: "text", text }] } });
        if (/ (wait|crash)$/.test(message.content)) {
          yield say("waiting");
          if (claudeState.slow.next) early = incoming.next();
          await new Promise<void>((resolve) => {
            claudeState.finish = resolve;
            options.abortController.signal.addEventListener("abort", () => resolve());
          });
          if (message.content.endsWith("crash")) throw new Error("Claude crashed");
        }
        yield say(`Claude heard ${message.content.split(": ").at(-1)}`);
        const total = (totals.get(base.session_id) ?? 0) + 0.25;
        totals.set(base.session_id, total);
        yield {
          type: "result", subtype: "success", is_error: false, ...base, result: "ok", total_cost_usd: total,
          usage: { input_tokens: 10, output_tokens: 1 }, user_message_uuids: [uuid],
        };
        // A command it had left running has ended. The turn about that has no message.
        if (message.content.endsWith("build")) {
          yield { type: "system", subtype: "init", ...base, model, tools: [], capabilities: [] };
          yield say("reading the log");
          await new Promise<void>((resolve) => {
            claudeState.finish = resolve;
            options.abortController.signal.addEventListener("abort", () => resolve());
          });
          if (options.abortController.signal.aborted) break;
          yield say("the build is green");
          yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok", total_cost_usd: total, usage: { input_tokens: 10, output_tokens: 1 } };
        }
      }
      await claudeState.slow.end;
    })();
    return Object.assign(gen, {
      interrupt: async () => void claudeState.finish(),
      close: () => {},
      applyFlagSettings: async () => {},
      setModel: async (name: string) => {
        await claudeState.slow.model;
        if (name === claudeState.refuses) throw new Error("model not found");
        model = name;
        child.models.push(name);
      },
    });
  },
}));

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ALLOWED_USER_IDS", FRIEND);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "SDK_ANTHROPIC_MODEL"]) vi.stubEnv(name, "");
vi.stubEnv("CODEX_BIN", path.resolve("tests/fixtures/codex-app-server.mjs"));
vi.stubEnv("THREAD_AUTO_TITLE", "0");

const { DATA_DIR } = await import("../../src/shared/paths.js");
const { CODEX_HOME } = await import("../../src/providers/codex/install.js");
const { claude } = await import("../../src/providers/claude/index.js");
const { codex } = await import("../../src/providers/codex/index.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { deleteConfig, getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { dispatchToSdkSession } = await import("../../src/bot/messages.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { enableAutoMode, setModelRouterEnabled } = await import("../../src/shared/model-router.js");
const models = await import("../../src/shared/models.js");
const session = await import("../../src/sdk/session.js");

const LOG = path.join(DATA_DIR, "codex.log");
vi.stubEnv("CODEX_LOG", LOG);
const CONFIG = path.join(DATA_DIR, "config.json");
vi.stubEnv("DISCORDCLAW_CONFIG", CONFIG);

const signIn = (contents: object) => writeFileSync(path.join(CODEX_HOME, "auth.json"), JSON.stringify(contents));
const askedFor = (method: string) =>
  (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean) : [])
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.method === method)
    .map(({ params }) => params);
/** The model a Claude was started with, and the conversation it took up. */
const started = (index: number) => [children[index].options.env.ANTHROPIC_MODEL, children[index].options.resume];
/** What Codex was told, message by message. */
const toldCodex = () => askedFor("turn/start").map(({ input }) => input[0].text as string);

/** Something that takes until it is told to go on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const CHANNEL = "100000000000000010";
const GUILD = "100000000000000011";
let next = 0;

function place(settings: Record<string, unknown> = {}, parentId: string | null = CHANNEL) {
  const id = `1000000000000003${String(next++).padStart(2, "0")}`;
  setChannelConfig(id, { settings, ...(parentId ? { parentId } : {}) });
  const sent: string[] = [];
  const target = {
    id, parentId, guildId: GUILD, sendTyping: async () => {},
    send: async (message: unknown) => {
      sent.push(typeof message === "string" ? message : ((message as { content?: string }).content ?? "[embed]"));
      return { id: "m", edit: async () => {} };
    },
  };
  const say = (text: string, userId = OPERATOR) =>
    dispatchToSdkSession({
      target, replyTarget: target, text, userId, userName: "op", sessionThreadId: id, channelId: parentId ?? id,
      guildId: GUILD, isDM: false, channelName: "general", attachmentNames: [],
    });
  const until = (pattern: RegExp) => vi.waitFor(() => expect(sent.join("\n")).toMatch(pattern), { timeout: 15_000, interval: 20 });
  const idle = () => vi.waitFor(() => expect(session.isSdkSessionBusy(id)).toBe(false), { timeout: 15_000, interval: 5 });
  /** Say something, and return what the channel was shown until it was answered. */
  const ask = async (text: string) => {
    sent.length = 0;
    await say(text);
    await until(/📊/);
    await idle();
    return sent.join("\n");
  };
  const command = (options: Record<string, string>, userId = OPERATOR) => slash("model", { sub: "set", ...options }, { id, parentId }, userId);
  return { id, target, sent, say, ask, until, idle, set: (name: string, userId?: string) => command({ name }, userId), command, settings: () => getChannelConfig(id)?.settings ?? {} };
}

const channelObject = ({ id, parentId }: { id: string; parentId: string | null }) => ({
  id, parentId, type: parentId ? ChannelType.PublicThread : ChannelType.GuildText, isThread: () => parentId !== null,
});

async function slash(commandName: string, options: Record<string, string>, where: { id: string; parentId: string | null }, userId = OPERATOR) {
  const replies: string[] = [];
  const reply = async (said: string | { content: string }) => void replies.push(typeof said === "string" ? said : said.content);
  await handleInteraction({
    commandName, guildId: GUILD, channelId: where.id, channel: channelObject(where), inGuild: () => true,
    user: { id: userId, tag: "someone", username: "someone", displayName: "someone" },
    options: { getSubcommand: () => options.sub, getString: (name: string) => options[name] ?? null, getChannel: () => null, getAttachment: () => null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true, deferReply: async () => {}, reply, editReply: reply,
  } as never);
  return replies.join("\n");
}

async function offered(where: { id: string; parentId: string | null }, typed = "", scope: string | null = null, commandName = "model") {
  let choices: Array<{ name: string; value: string }> = [];
  await handleInteraction({
    commandName, guildId: GUILD, channelId: where.id, channel: channelObject(where), user: { id: OPERATOR },
    isAutocomplete: () => true, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    options: { getFocused: () => ({ name: commandName === "model" ? "name" : "model", value: typed }), getString: () => scope },
    respond: async (list: typeof choices) => void (choices = list),
  } as never);
  return choices;
}

beforeAll(async () => {
  initDb();
  session.ensureSdkDirs();
  mkdirSync(CODEX_HOME, { recursive: true });
});
beforeEach(async () => {
  children.length = 0;
  totals.clear();
  claudeState.refuses = "";
  claudeState.slow = {};
  writeFileSync(LOG, "");
  signIn({ OPENAI_API_KEY: "fake" });
  writeFileSync(CONFIG, JSON.stringify({ modelServers: { box: { baseUrl: "http://box:3001", model: "some-model", description: "not private" } } }));
  resetAppConfigCache();
  setChannelConfig(CHANNEL, { settings: {} });
  vi.spyOn(claude, "listModels").mockResolvedValue([
    { id: "claude-opus-5-5", maxInputTokens: 1_000_000 },
    { id: "claude-sonnet-5-5", maxInputTokens: 1_000_000 },
    { id: "claude-haiku-5-5", maxInputTokens: 200_000 },
  ]);
  vi.spyOn(codex, "listModels").mockResolvedValue([{ id: "codex/default" }, { id: "codex/gpt-test" }, { id: "codex/gpt-other" }]);
  await models.listModels({ force: true });
});
afterEach(async () => {
  await session.stopAllSdkSessions();
  for (const key of ["selected_model", "model_router", "model_auto"]) deleteConfig(key);
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  resetAppConfigCache();
});

describe("another model of the same agent", () => {
  it("answers from the next message on, in the same Claude and the same conversation", async () => {
    const t = place();
    expect(await t.ask("one")).toContain("running on `opus-5-5` · Claude");
    const said = await t.set("sonnet-5-5");
    expect(said).toContain("**sonnet-5-5 · Claude** answers here from the next message on. It has the whole conversation.");
    expect(said).toContain("once without the cache");

    expect(await t.ask("two")).toContain("running on `sonnet-5-5` · Claude");
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ models: ["claude-sonnet-5-5"], prompts: ["[op]: one", "[op]: two"] });
    expect(t.settings()).toMatchObject({ threadModel: "claude-sonnet-5-5", model: "claude-sonnet-5-5", sdkSessionId: "claude-1" });

    // And it stays when the agent is started again.
    await session.stopSdkSession(t.id);
    await t.ask("three");
    expect(started(1)).toEqual(["claude-sonnet-5-5", "claude-1"]);
  });

  it("does the same in Codex", async () => {
    const t = place({ threadModel: "codex/gpt-test" });
    await t.ask("one");
    expect(await t.set("codex/gpt-other")).toContain("**gpt-other · Codex** answers here");
    expect(await t.ask("two")).toContain("running on `gpt-other` · Codex");
    expect(askedFor("thread/start")).toHaveLength(1);
    expect(askedFor("turn/start").map(({ model }) => model)).toEqual([undefined, "gpt-other"]);
  });

  it("takes over in the middle of a reply", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    expect(await t.set("sonnet-5-5")).toContain("right away");
    claudeState.finish();
    await t.until(/📊/);
    expect(children).toHaveLength(1);
    expect(children[0].models).toEqual(["claude-sonnet-5-5"]);
    // The request that was running is still the old model's, and that is no failover.
    expect(t.sent.at(-1)).toMatch(/📊 claude-opus-5-5 · /);
  });

  it("ends up with the last of two choices, however long the first one takes", async () => {
    const t = place();
    await t.ask("one");
    const slow = gate();
    claudeState.slow.model = slow.opened;
    const answers = [t.set("sonnet-5-5"), t.set("haiku-5-5")];
    slow.open();
    expect((await Promise.all(answers)).join()).toMatch(/sonnet-5-5 · Claude[\s\S]*haiku-5-5 · Claude/);
    expect(t.settings()).toMatchObject({ threadModel: "claude-haiku-5-5", model: "claude-haiku-5-5" });
    expect(children[0].models).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
  });

  it("keeps the second choice when the first is refused late", async () => {
    const t = place();
    await t.ask("one");
    const slow = gate();
    claudeState.slow.model = slow.opened;
    claudeState.refuses = "claude-sonnet-5-5";
    const answers = [t.set("sonnet-5-5"), t.set("haiku-5-5")];
    slow.open();
    expect((await Promise.all(answers))[0]).toContain("Nothing changed");
    expect(t.settings()).toMatchObject({ threadModel: "claude-haiku-5-5" });
    expect(children[0].models).toEqual(["claude-haiku-5-5"]);
  });

  it("does not wait for an agent that ends meanwhile", async () => {
    const t = place();
    await t.ask("one");
    claudeState.slow.model = new Promise(() => {});
    const said = t.set("sonnet-5-5");
    await vi.waitFor(() => expect(t.settings().threadModel).toBe("claude-sonnet-5-5"));
    await session.stopSdkSession(t.id);
    expect(await said).toContain("**sonnet-5-5 · Claude** answers here from the next message on");
    await t.ask("two");
    expect(started(1)).toEqual(["claude-sonnet-5-5", "claude-1"]);
  });

  it("counts before the agent has started, also when it takes a choice back", async () => {
    const t = place({ threadModel: "claude-haiku-5-5" });
    await t.say("one");
    setChannelConfig(t.id, { settings: {} });
    expect(await session.applySdkModel(t.id)).toBe("now");
    await t.until(/📊/);
    expect(started(0)).toEqual(["claude-opus-5-5", undefined]);
  });

  it("changes nothing when the agent refuses it", async () => {
    const t = place();
    await t.ask("one");
    const before = t.settings();
    claudeState.refuses = "claude-sonnet-5-5";
    expect(await t.set("sonnet-5-5")).toMatch(/Nothing changed.*model not found/s);
    expect(t.settings()).toEqual(before);
    await t.ask("two");
    expect(children).toHaveLength(1);
  });

  it("says so when that is the model already, and keeps it from then on", async () => {
    const t = place();
    await t.ask("one");
    expect(await t.set("opus-5-5")).toContain("is on **opus-5-5 · Claude** already");
    expect(t.settings().threadModel).toBe("claude-opus-5-5");
    expect(children[0].models).toEqual([]);
  });

  it("begins with the text of the thread when the conversation is too long for the new model", async () => {
    const t = place();
    await t.ask("one");
    setChannelConfig(t.id, { settings: { ...t.settings(), contextTokens: 400_000 } });
    expect(await t.set("haiku-5-5")).toContain("gets what was written in this thread");
    await t.ask("two");
    expect(children[1].options.resume).toBeUndefined();
    expect(children[1].prompts[0]).toMatch(/<earlier_conversation>[\s\S]*Claude heard one[\s\S]*<\/earlier_conversation>\n\n\[op\]: two$/);
  });
});

describe("a model of another agent", () => {
  it("gets what was written so far, and the old agent goes on from its own record later", async () => {
    const t = place();
    await t.ask("one");
    const there = await t.set("codex/gpt-test");
    expect(there).toContain("**gpt-test · Codex** answers here from the next message on. It gets what was written in this thread");
    expect(there).toContain("this conversation now goes to Codex");
    expect(session.hasLiveSdkSession(t.id)).toBe(false);

    expect(await t.ask("two")).toContain("🔀 Codex takes over with the last 2 messages of this thread");
    expect(toldCodex()[0]).toMatch(/^<earlier_conversation>[\s\S]*\none\n[\s\S]*Claude heard one[\s\S]*<\/earlier_conversation>\n\n\[op\]: two$/);
    expect(toldCodex()[0].match(/two/g)).toHaveLength(1);
    expect(t.settings()).toMatchObject({ provider: "codex", sdkSessionId: "thread-1", otherConversations: [{ sdkSessionId: "claude-1" }] });

    // Only what is new, after that.
    await t.ask("three");
    expect(toldCodex()[1]).toBe("[op]: three");

    expect(await t.set("opus-5-5")).toContain("goes on with its own earlier conversation here");
    expect(await t.ask("four")).toMatch(/🔀 back to Claude's own conversation here, with 4 messages from meanwhile/);
    expect(children[1].options.resume).toBe("claude-1");
    expect(children[1].prompts[0]).toContain("answer to [op]: three");
    expect(children[1].prompts[0]).not.toContain("Claude heard one");
    expect(t.settings()).toMatchObject({ provider: "claude", otherConversations: [{ provider: "codex", sdkSessionId: "thread-1" }] });
  });

  it("waits for the running reply, and keeps what is said meanwhile for the new agent", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    expect(await t.set("codex/gpt-test")).toContain("once the running reply is done");
    await t.say("for the new one");
    expect(t.sent.join("\n")).not.toContain("steered");
    claudeState.finish();
    await t.until(/Claude heard[\s\S]*Codex takes over[\s\S]*answer to/);
    expect(children[0].prompts).toEqual(["[op]: wait"]);
    expect(toldCodex()).toHaveLength(1);
    expect(toldCodex()[0]).toMatch(/\[op\]: for the new one$/);
  });

  it("waits as well for a turn that the agent began by itself", async () => {
    const t = place();
    await t.say("build");
    await t.until(/reading the log/);
    expect(await t.set("codex/gpt-test")).toContain("once the running reply is done");
    claudeState.finish();
    await t.until(/the build is green/);
    expect(await t.ask("and now?")).toMatch(/Codex takes over[\s\S]*answer to/);
  });

  it("takes over at once with /interrupt", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    await t.set("codex/gpt-test");
    await t.say("go on");
    await session.interruptSdkSession(t.id);
    await t.until(/Codex takes over[\s\S]*answer to/);
    expect(toldCodex()[0]).toMatch(/\[op\]: go on$/);
  });

  it("can be called off while the reply is running", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    await t.set("codex/gpt-test");
    await t.say("for whom?");
    expect(await t.set("opus-5-5")).toContain("**opus-5-5 · Claude** answers here");
    claudeState.finish();
    await t.until(/Claude heard for whom\?/);
    expect(children).toHaveLength(1);
    expect(askedFor("turn/start")).toHaveLength(0);
  });

  it("can be called off while the agent before is ending, and loses no message", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    const slow = gate();
    claudeState.slow.end = slow.opened;
    await t.set("codex/gpt-test");
    await t.say("for whom?");
    await session.interruptSdkSession(t.id);
    await t.set("opus-5-5");
    slow.open();
    await t.until(/Claude heard for whom\?/);
    expect(askedFor("turn/start")).toHaveLength(0);
  });

  it("gets a message that the agent before was given and has not begun with", async () => {
    const t = place();
    const slow = gate();
    claudeState.slow.next = slow.opened;
    await t.say("wait");
    await t.until(/waiting/);
    await t.say("too late");
    claudeState.finish();
    await t.until(/📊/);
    await t.set("codex/gpt-test");
    slow.open();
    await t.until(/Codex takes over[\s\S]*answer to/);
    expect(toldCodex()[0]).toMatch(/\[op\]: too late$/);
    expect(children[0].prompts).toEqual(["[op]: wait"]);
  });

  it("does not do again what the agent before crashed on", async () => {
    const t = place();
    await t.say("crash");
    await t.until(/waiting/);
    await t.set("codex/gpt-test");
    await t.say("and then this");
    claudeState.finish();
    await t.until(/Claude crashed[\s\S]*Codex takes over[\s\S]*answer to/);
    expect(toldCodex()).toHaveLength(1);
    expect(toldCodex()[0]).toMatch(/\[op\]: and then this$/);
  });

  it("stays the one that was chosen when a scheduled job comes in meanwhile", async () => {
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    await t.set("codex/gpt-test");
    session.submitToSdkSession(t.target, { text: "the job", userId: OPERATOR, userName: "job", modelOverride: "codex/gpt-other", scheduled: true });
    claudeState.finish();
    await t.until(/answer to/);
    expect(askedFor("thread/start").map(({ model }) => model)).toEqual(["gpt-test"]);
  });

  it("does not answer a waiting message of somebody who may not use it", async () => {
    signIn({ tokens: { access_token: "fake" } }); // the operator's own plan
    const t = place();
    await t.say("wait");
    await t.until(/waiting/);
    await t.say("for Claude", FRIEND);
    await t.set("codex/gpt-test");
    claudeState.finish();
    await t.until(/subscription|plan/);
    await vi.waitFor(() => expect(session.hasLiveSdkSession(t.id)).toBe(false));
    expect(toldCodex()).toEqual([]);
    await t.ask("for Codex");
    expect(toldCodex()).toHaveLength(1);
    expect(toldCodex()[0]).toMatch(/\[op\]: for Codex$/);
  });

  it("nor one that came in for Claude, when the move is called off", async () => {
    signIn({ tokens: { access_token: "fake" } });
    const t = place({ threadModel: "codex/gpt-test" });
    await t.say("wait");
    await t.until(/waiting/);
    await t.set("opus-5-5");
    await t.say("for Claude", FRIEND);
    await t.set("codex/gpt-test");
    await t.say("go on");
    await t.until(/also/);
    expect(askedFor("turn/steer").map(({ input }) => input[0].text)).toEqual(["[op]: go on"]);
    expect(children).toHaveLength(0);
  });

  it("is refused to somebody who may not use that agent", async () => {
    signIn({ tokens: { access_token: "fake" } }); // the operator's own plan
    const t = place();
    expect(await t.set("codex/gpt-test", FRIEND)).toMatch(/^❌/);
    expect(t.settings()).toEqual({});
    expect(await t.set("codex/gpt-test")).toContain("gpt-test · Codex");
  });

  it("is forgotten with the rest by /clear", async () => {
    const t = place();
    await t.ask("one");
    await t.set("codex/gpt-test");
    await t.ask("two");
    await slash("clear", {}, { id: t.id, parentId: CHANNEL });
    expect(Object.keys(t.settings()).filter((name) => !["threadModel", "localModel"].includes(name))).toEqual([]);
    await t.ask("three");
    expect(toldCodex().at(-1)).toBe("[op]: three");
  });

  it("adds up what the whole thread cost", async () => {
    const t = place();
    await t.ask("one");
    await t.set("box");
    await t.ask("two"); // the server's own price is not known
    await t.set("opus-5-5");
    await t.ask("three");
    expect(t.settings()).toMatchObject({ spentUsd: 0.5 });
  });
});

describe("a model server", () => {
  it("is one more place to switch to, and never gets the main connection's conversation itself", async () => {
    const t = place();
    await t.ask("one");
    const said = await t.set("box");
    expect(said).toContain("**some-model · box** answers here");
    expect(said).toContain("this conversation now goes to the server `box`");
    expect(await t.ask("two")).toContain("🔀 box takes over with the last 2 messages");
    expect(children[1].options.env.ANTHROPIC_BASE_URL).toBe("http://box:3001");
    expect(children[1].options.resume).toBeUndefined();
    expect(children[1].prompts[0]).toContain("Claude heard one");

    await t.set("opus-5-5");
    await t.ask("three");
    expect(children[2].options.resume).toBe("claude-1");
    expect(children[2].options.env.ANTHROPIC_BASE_URL).not.toBe("http://box:3001");
  });

  it("is refused while it cannot be used, and nothing changes", async () => {
    writeFileSync(CONFIG, JSON.stringify({ modelServers: { box: { baseUrl: "http://box:3001", model: "m", apiKey: "${NOT_SET_ANYWHERE}" } } }));
    resetAppConfigCache();
    const t = place();
    expect(await t.set("box")).toContain("needs `NOT_SET_ANYWHERE` in .env");
    expect(t.settings()).toEqual({});
  });

  it("keeps an old conversation that does not say where it ran", async () => {
    const t = place({ localModel: "box", sdkSessionId: "from-before" });
    await t.set("opus-5-5");
    expect(await t.ask("hello")).toContain("🔀 Claude takes over");
    expect(children[0].options.resume).toBeUndefined();
    await t.set("box");
    await t.ask("again");
    expect(children[1].options.resume).toBe("from-before");
  });
});

describe("default and auto in a thread", () => {
  it("default follows the bot again, also to another agent", async () => {
    const t = place();
    await t.set("codex/gpt-test");
    await t.ask("one");
    expect(await t.set("default")).toContain("opus-5-5 · Claude");
    expect(t.settings()).not.toHaveProperty("threadModel");
    await t.ask("two");
    expect(children[0].prompts[0]).toMatch(/answer to \[op\]: one[\s\S]*\[op\]: two$/);
    // It counted once: a later change of the bot's default leaves the conversation alone.
    models.setSelectedModel("codex/gpt-test");
    await session.stopSdkSession(t.id);
    await t.ask("three");
    expect(children[1].options.resume).toBe("claude-1");
  });

  it("default does not leave it open who answers after the next change of the bot's", async () => {
    const [stays, returns] = [place(), place({ threadModel: "codex/gpt-test" })];
    await stays.ask("one");
    await stays.set("default");
    await returns.ask("one");
    await returns.set("default");
    models.setSelectedModel("codex/gpt-other");
    await session.stopSdkSession(stays.id);
    await stays.ask("two");
    await returns.ask("two");
    expect(children).toHaveLength(3);
    expect(children[1].options.resume).toBe("claude-1");
    expect(toldCodex()).toHaveLength(1);
  });

  it("a lost conversation from before there were several agents stays with Claude", async () => {
    models.setSelectedModel("codex/gpt-test");
    const t = place({ sdkSessionId: "gone" });
    await t.ask("hello");
    expect(children).toHaveLength(2);
    expect(children[1].options.resume).toBeUndefined();
    expect(t.settings()).toMatchObject({ provider: "claude", server: false });
    expect(toldCodex()).toEqual([]);
  });

  it("a choice made while the router is thinking comes before its pick", async () => {
    enableAutoMode();
    try {
      const slow = gate();
      const judge = vi.spyOn(claude, "ask").mockImplementation(async () => {
        await slow.opened;
        return { tier: "coding", reason: "test" };
      });
      const t = place();
      const said = t.say("how do I set up a cron for this");
      await vi.waitFor(() => expect(judge).toHaveBeenCalled());
      await t.set("haiku-5-5");
      slow.open();
      await said;
      await t.until(/📊/);
      expect(started(0)).toEqual(["claude-haiku-5-5", undefined]);
      expect(t.sent.join("\n")).not.toContain("🧭");
    } finally {
      setModelRouterEnabled(false);
    }
  });

  it("auto lets the router pick for the next message", async () => {
    enableAutoMode();
    try {
      const t = place({ threadModel: "claude-haiku-5-5" });
      await t.ask("one");
      expect(await t.set("auto")).toContain("The router picks the model here");
      expect(await t.ask("fix this: ```ts\nconst a: string = 1;\n``` it throws a TypeError in src/a.ts")).toContain("🧭 `opus-5-5`");
      expect(started(1)).toEqual(["claude-opus-5-5", "claude-1"]);
    } finally {
      setModelRouterEnabled(false);
    }
  });
});

describe("/model set in a channel", () => {
  it("counts for new threads, and leaves an open conversation with its agent", async () => {
    const open = place();
    await open.ask("one");
    const said = await slash("model", { sub: "set", name: "codex/gpt-test" }, { id: CHANNEL, parentId: null });
    expect(said).toContain("New threads in this channel start on **gpt-test · Codex**");
    expect(await open.ask("two")).not.toContain("Codex");
    await session.stopSdkSession(open.id);
    await open.ask("three");
    expect(started(1)).toEqual(["claude-opus-5-5", "claude-1"]);

    expect(await place().ask("hello")).toContain("running on `gpt-test` · Codex");
  });

  it("gives an open conversation of the same agent the model when it next starts", async () => {
    const open = place();
    await open.ask("one");
    await slash("model", { sub: "set", name: "sonnet-5-5" }, { id: CHANNEL, parentId: null });
    await session.stopSdkSession(open.id);
    await open.ask("two");
    expect(started(1)).toEqual(["claude-sonnet-5-5", "claude-1"]);
  });

  it("does not move a conversation to or from a model server", async () => {
    const before = place({ sdkSessionId: "from-before" });
    await slash("model", { sub: "set", name: "box" }, { id: CHANNEL, parentId: null });
    await before.ask("hello");
    expect(children[0].options).toMatchObject({ resume: "from-before" });
    expect(children[0].options.env.ANTHROPIC_BASE_URL).not.toBe("http://box:3001");
    await place().ask("hello");
    expect(children[1].options.env.ANTHROPIC_BASE_URL).toBe("http://box:3001");
  });
});

describe("the list", () => {
  const here = { id: "100000000000000399", parentId: CHANNEL };
  const names = (choices: Array<{ name: string }>) => choices.map(({ name }) => name);

  it("has every agent's models and the servers, says who answers, and marks what is on", async () => {
    setChannelConfig(here.id, { settings: { threadModel: "codex/gpt-test", localModel: false } });
    expect(names(await offered(here))).toEqual([
      "default — as new threads in this channel: opus-5-5 · Claude",
      "local-model · local (your own hardware, private and free)",
      "some-model · box (not private)",
      "● gpt-test · Codex",
      "opus-5-5 · Claude",
      "sonnet-5-5 · Claude",
      "haiku-5-5 · Claude",
      "own choice · Codex",
      "gpt-other · Codex",
    ]);
  });

  it("is searched by model and by agent, and takes a label that was typed", async () => {
    expect(names(await offered(here, "codex other"))).toEqual(["gpt-other · Codex"]);
    expect((await offered(here, "sonnet-5-5 · Claude")).map(({ value }) => value)).toEqual(["claude-sonnet-5-5"]);
    const t = place();
    expect(await t.set("sonnet-5-5 · Claude")).toContain("**sonnet-5-5 · Claude**");
  });

  describe("a label that was typed, when two have the same model", () => {
    beforeEach(async () => {
      writeFileSync(CONFIG, JSON.stringify({ modelServers: { box: { baseUrl: "http://box:3001", model: "claude-opus-5-5", description: "ours · not private" } } }));
      resetAppConfigCache();
      vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "claude-opus-5-5" }, { id: "gpt-test" }]);
      await models.listModels({ force: true });
    });

    it.each(["claude-opus-5-5 · box", "● claude-opus-5-5 · Box", "claude-opus-5-5 · box (ours · not private)", "opus · box"])(
      "keeps to the server: %s",
      async (label) => {
        const t = place();
        expect(await t.set(label)).toContain("**claude-opus-5-5 · box** answers here");
        expect(t.settings()).toMatchObject({ localModel: "box" });
      },
    );

    it("keeps to the agent", async () => {
      const t = place();
      await t.set("gpt-test · Codex");
      expect(t.settings()).toMatchObject({ threadModel: "codex/gpt-test" });
      await t.set("gpt-test · Claude");
      expect(t.settings()).toMatchObject({ threadModel: "gpt-test" });
      expect(await t.set("gpt-other · Claude")).toContain("is not a model this bot can use");
      expect(t.settings()).toMatchObject({ threadModel: "gpt-test" });
    });

    it("keeps to the agent for the whole bot, also while its list cannot be read", async () => {
      const t = place();
      await t.command({ name: "gpt-test · Codex", where: "everywhere" });
      expect(models.getSelectedModel()).toBe("codex/gpt-test");
      models.invalidateModelCache();
      vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no answer"));
      await t.command({ name: "gpt-new · Codex", where: "everywhere" });
      expect(models.getSelectedModel()).toBe("codex/gpt-new");
    });

    it("knows an agent's own choice, also while its list cannot be read", async () => {
      const t = place();
      await t.set("own choice · Codex");
      expect(t.settings()).toMatchObject({ threadModel: "codex/default" });
      models.invalidateModelCache();
      vi.spyOn(codex, "listModels").mockRejectedValue(new Error("no answer"));
      await t.command({ name: "own choice · Codex", where: "everywhere" });
      expect(models.getSelectedModel()).toBe("codex/default");
    });

    it("refuses a line that names two agents", async () => {
      const t = place();
      for (const line of ["codex · Claude", "codex/gpt-test · Claude"]) {
        expect(await t.set(line)).toContain("is not a model this bot can use");
      }
      models.invalidateModelCache();
      vi.spyOn(claude, "listModels").mockRejectedValue(new Error("no answer"));
      expect(await t.set("codex/gpt-test · Claude")).toContain("is not a model this bot can use");
      expect(t.settings()).toEqual({});
    });

    it("says in /thread that the agent it names is not set up", async () => {
      signIn({});
      const where = { id: CHANNEL, parentId: null };
      expect(await slash("thread", { prompt: "hello", model: "gpt-test · Codex" }, where)).toContain("Codex is not set up on this bot");
    });

    it("does not take a server for a model of the whole bot", async () => {
      const t = place();
      expect(await t.command({ name: "claude-opus-5-5 · box", where: "everywhere" })).toContain("`box` is a model server");
      expect(models.getSelectedModel()).toBeUndefined();
    });

    it("goes to nobody when it names somebody unknown", async () => {
      const t = place();
      expect(await t.set("claude-opus-5-5 · gone")).toContain("`gone` is no agent or model server of this bot");
      expect(t.settings()).toEqual({});
    });

    it("follows the channel with the whole line for default", async () => {
      setChannelConfig(CHANNEL, { settings: { localModel: "box" } });
      const t = place({ threadModel: "claude-opus-5-5", localModel: false });
      const line = names(await offered({ id: t.id, parentId: CHANNEL })).find((name) => name.startsWith("default"));
      expect(line).toContain("claude-opus-5-5 · box");
      await t.set(line!);
      expect(t.settings()).not.toHaveProperty("localModel");
      expect(t.settings()).not.toHaveProperty("threadModel");
    });
  });

  it("says when Claude is behind a proxy, wherever it names it", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:4000");
    const t = place();
    const mine = { id: t.id, parentId: CHANNEL };
    try {
      expect(names(await offered(mine, "opus"))).toEqual([
        "default — as new threads in this channel: opus-5-5 · Claude (proxy)",
        "● opus-5-5 · Claude (proxy)",
      ]);
      expect(names(await offered(mine, "gpt-test"))).toEqual(["gpt-test · Codex"]);
      expect(names(await offered(mine, "sonnet proxy"))).toEqual(["sonnet-5-5 · Claude (proxy)"]);

      for (const typed of ["sonnet-5-5 · Claude (proxy)", "sonnet-5-5 · Claude"]) {
        await t.set("default");
        expect(await t.set(typed)).toContain("**sonnet-5-5 · Claude (proxy)**");
        expect(t.settings()).toMatchObject({ threadModel: "claude-sonnet-5-5" });
      }
      expect(await t.ask("hello")).toContain("running on `sonnet-5-5` · Claude (proxy)");
      await t.set("codex/gpt-test");
      expect(await t.set("opus-5-5")).toContain("this conversation now goes to Claude (proxy).");
    } finally {
      vi.stubEnv("ANTHROPIC_BASE_URL", "");
    }
  });

  it("has auto and no servers for the whole bot", async () => {
    const values = (await offered(here, "", "everywhere")).map(({ value }) => value);
    expect(values.slice(0, 2)).toEqual(["auto", "default"]);
    expect(values).not.toContain("box");
    expect(values).toContain("codex/gpt-test");
  });

  it("does not let one agent's models push out another's", async () => {
    vi.spyOn(claude, "listModels").mockResolvedValue(Array.from({ length: 40 }, (_, i) => ({ id: `claude-opus-${i}` })));
    await models.listModels({ force: true });
    const choices = await offered(here);
    expect(choices).toHaveLength(25);
    expect(names(choices).filter((name) => name.endsWith("Codex"))).toHaveLength(3);
  });

  it("shows whole ids where two would look the same", async () => {
    vi.spyOn(claude, "listModels").mockResolvedValue([{ id: "anthropic.claude-opus-5-5" }, { id: "claude-opus-5-5" }]);
    await models.listModels({ force: true });
    expect(names(await offered(here, "opus"))).toEqual(expect.arrayContaining(["anthropic.claude-opus-5-5 · Claude", "claude-opus-5-5 · Claude"]));
  });
});

describe("a new thread", () => {
  it("starts on a model and an effort with /thread", async () => {
    const t = place({}, CHANNEL);
    const thread = { id: t.id, parentId: CHANNEL, guildId: GUILD, name: "t", send: async () => ({ id: "m", edit: async () => {} }) };
    const starter = vi.fn(async (_message: { content: string }) => ({ id: "starter", startThread: async () => thread }));
    const replies: string[] = [];
    const reply = async (said: string | { content: string }) => void replies.push(typeof said === "string" ? said : said.content);
    const options: Record<string, string> = { prompt: "hello", model: "sonnet-5-5", effort: "high" };
    await handleInteraction({
      commandName: "thread", guildId: GUILD, channelId: CHANNEL, inGuild: () => true,
      channel: { ...channelObject({ id: CHANNEL, parentId: null }), name: "general", send: starter },
      user: { id: OPERATOR, tag: "someone", username: "someone", displayName: "someone" },
      options: { getString: (name: string) => options[name] ?? null, getChannel: () => null, getAttachment: () => null },
      isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
      isChatInputCommand: () => true, deferReply: async () => {}, reply, editReply: reply,
    } as never);
    expect(replies.at(-1)).toContain("`sonnet-5-5 · Claude`, high effort");
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(started(0)).toEqual(["claude-sonnet-5-5", undefined]);
    expect(children[0].options.effort).toBe("high");
  });
});
