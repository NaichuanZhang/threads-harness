// Model servers from data/config.json: what the config accepts, how a server is
// chosen, and what a session gets. Real config, commands, messages and sessions;
// only the Agent SDK's query() and the Discord objects are stand-ins.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Collection, MessageType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const dir = mkdtempSync(join(tmpdir(), "model-servers-"));
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "cloud-secret");
for (const name of ["BASE_URL", "MODEL", "CONTEXT", "MAX_OUTPUT", "LEAN"]) vi.stubEnv(`LOCAL_LLM_${name}`, "");

/** Options of every child that was started. */
const started: Array<{ env: Record<string, string>; tools?: unknown; systemPrompt?: unknown }> = [];
/** What they were told. */
const prompts: string[] = [];
/** What a child does with a message before its turn ends, and the error that turn ends with. */
let script: { says?: unknown[]; error?: string; dies?: string } = {};
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string } }>; options: (typeof started)[number] }) => {
    started.push(options);
    const base = { session_id: "transcript", parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const { message } of prompt) {
        prompts.push(message.content);
        yield { type: "system", subtype: "init", ...base, model: options.env.ANTHROPIC_MODEL, tools: [], capabilities: [] };
        for (const said of script.says ?? []) yield { ...base, ...(said as object) };
        if (script.dies) throw new Error(script.dies);
        yield {
          type: "result", subtype: "success", is_error: script.error !== undefined, ...base, result: script.error ?? "ok",
          usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 5,
        };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {}, applyFlagSettings: async () => {} });
  },
}));
vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));

const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { cancelQuestionsFor, createQuestion, findLiveQuestionForMessage, waitForAnswer } = await import("../../src/agent/questions.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { handleMessage, setMessageClient } = await import("../../src/bot/messages.js");
const { buildConversationView } = await import("../../src/bot/model-show.js");
const { PROVIDERS } = await import("../../src/providers/registry.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { getModelServer, hideAddress, listModelServers, resolveServerName, serverCost, serverHost, serverProblem } = await import(
  "../../src/shared/local-model.js"
);
const { parseCronJobCreate, parseCronJobPatch } = await import("../../src/cron/validate.js");
const { applyThreadModelChoice, pinnedModel, resolveThreadModelChoice } = await import("../../src/shared/thread-model.js");
const { getSelectedModel } = await import("../../src/shared/models.js");
const sdk = await import("../../src/sdk/session.js");

const gateway = {
  baseUrl: "http://gateway:3001/v1", model: "some-model", apiKey: "${MY_KEY}", emoji: "🛰️", description: "not private",
};
const bigBox = { baseUrl: "http://big-box:8080", model: "big", contextTokens: 131072 };

function useServers(modelServers: Record<string, unknown>): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ modelServers }));
  resetAppConfigCache();
}

beforeAll(() => {
  initDb();
  setMessageClient({ user: { id: "bot1" } } as never);
});
beforeEach(() => {
  started.length = 0;
  prompts.length = 0;
  script = {};
  vi.stubEnv("MY_KEY", "gateway-key");
  useServers({ gateway, "big-box": bigBox });
});
afterEach(() => sdk.stopAllSdkSessions());
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetAppConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("modelServers in the config", () => {
  const parse = (name: string, entry: object) => () => parseAppConfig({ modelServers: { [name]: entry } });

  it("needs only an address and a model", () => {
    expect(parseAppConfig({}).modelServers).toEqual({});
    expect(parse("mine", { baseUrl: "http://x", model: "m" })().modelServers.mine).toEqual({
      baseUrl: "http://x", model: "m", contextTokens: 32768, maxOutputTokens: 8192, emoji: "🔌", description: "",
    });
  });

  it("rejects names that cannot be typed, bad addresses and typos", () => {
    for (const name of ["Big", "a", "my server", "-x"]) expect(parse(name, bigBox), name).toThrow();
    expect(parse("mine", { ...bigBox, baseUrl: "gateway:3001" })).toThrow();
    expect(parse("mine", { ...bigBox, key: "k" })).toThrow();
  });

  it("rejects names that already mean something", () => {
    const taken = ["local", "auto", "router", "opus", "sonnet", "haiku", "fable", "mythos", ...PROVIDERS.map(({ id }) => id)];
    for (const name of taken) expect(parse(name, bigBox), name).toThrow();
  });
});

describe("choosing a server", () => {
  it("lists every server that can be used, the local one first", () => {
    expect(listModelServers().map((s) => s.name)).toEqual(["local", "gateway", "big-box"]);
    expect(resolveThreadModelChoice("Gateway", [])).toEqual({ kind: "server", name: "gateway" });
  });

  it("is the same choice when its key is not set, and says what is missing", () => {
    vi.stubEnv("MY_KEY", "");
    expect(listModelServers().map((s) => s.name)).toEqual(["local", "big-box"]);
    expect(resolveThreadModelChoice("gateway", ["gateway", "claude-opus-5-5"])).toEqual({ kind: "server", name: "gateway" });
    expect(serverProblem("gateway")).toMatch(/`gateway` needs `MY_KEY` in \.env.*restart/);
    expect(() => getModelServer("gateway")).toThrow("`MY_KEY`");
    expect(serverProblem("toString")).toContain("not in `modelServers`");
    expect(serverProblem("local")).toBeUndefined();
  });

  it("is lean on a small context unless the entry says otherwise", () => {
    expect(getModelServer("gateway").lean).toBe(true);
    expect(getModelServer("big-box").lean).toBe(false);
    useServers({ "big-box": { ...bigBox, lean: true } });
    expect(getModelServer("big-box").lean).toBe(true);
  });

  it("goes by the thread first, then by the channel", () => {
    expect(resolveServerName(undefined, { localModel: "gateway" })).toBe("gateway");
    expect(resolveServerName({ localModel: true }, { localModel: "gateway" })).toBe("local");
    expect(resolveServerName({ localModel: "gateway" }, { localModel: true })).toBe("gateway");
    expect(resolveServerName({ localModel: false }, { localModel: "gateway" })).toBeUndefined();
  });

  it("replaces a pinned cloud model, and is replaced by one", () => {
    const onServer = applyThreadModelChoice({ threadModel: "claude-opus-5-5" }, { kind: "server", name: "gateway" });
    expect(onServer).toEqual({ localModel: "gateway" });
    expect(pinnedModel(onServer, { threadModel: "claude-opus-5-5" })).toBeUndefined();
    const cloud = applyThreadModelChoice(onServer, { kind: "model", id: "claude-opus-5-5" });
    expect(resolveServerName(cloud, undefined)).toBeUndefined();
  });

  it("claims no price for it", () => {
    expect(serverCost("local")).toBe("local, $0");
    expect(serverCost("gateway")).toBe("gateway, cost not tracked");
  });
});

let n = 0;
/** A channel or thread, with everything it was shown. */
function place(settings: Record<string, unknown> = {}) {
  const id = `servers-${++n}`;
  setChannelConfig(id, { settings });
  const said: string[] = [];
  const target = {
    id, parentId: null as string | null, guildId: "servers-guild", name: "t", sendTyping: async () => {},
    send: async (m: unknown) => {
      said.push(typeof m === "string" ? m : ((m as { content?: string }).content ?? ""));
      return { id: "m", edit: async () => {} };
    },
  };
  const quiet = () =>
    vi.waitFor(() => {
      expect(said.length).toBeGreaterThan(0);
      expect(sdk.isSdkSessionBusy(id)).toBe(false);
    }, { timeout: 10_000 });
  /** Send one message and return what the bot said since. */
  const say = async (text = "hello") => {
    said.length = 0;
    sdk.submitToSdkSession(target as never, { text, userId: OPERATOR, userName: "someone" });
    await quiet();
    return said.join("\n");
  };
  return { id, target, said, quiet, say, setting: () => getChannelConfig(id)?.settings.localModel };
}

describe("a session on a server", () => {
  it("gets the server's address, model and key, never the cloud's", async () => {
    const said = await place({ localModel: "gateway" }).say();
    expect(said).toContain("🛰️ running on gateway, `some-model` (gateway:3001) — lean mode");
    expect(said).toContain("gateway, cost not tracked");
    expect(said).not.toContain("$");
    expect(started).toHaveLength(1);
    expect(started[0]!.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://gateway:3001",
      ANTHROPIC_MODEL: "some-model",
      ANTHROPIC_API_KEY: "gateway-key",
      ANTHROPIC_AUTH_TOKEN: "gateway-key",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "32768",
    });
    expect(JSON.stringify(started[0]!.env)).not.toContain("cloud-secret");
    expect(started[0]!.systemPrompt).toContain("the model `some-model`");
  });

  it("has every tool when there is room for them", async () => {
    expect(await place({ localModel: "big-box" }).say()).toContain("full tools");
    expect(started[0]!.tools).toBeUndefined();
    expect(JSON.stringify(started[0]!.systemPrompt)).toContain("start a cloud thread");
  });

  // Written out, so that one dropped from the shared list is noticed.
  const MAIN_CONNECTION = {
    ANTHROPIC_CUSTOM_HEADERS: "x-proxy-key: header-secret",
    CLAUDE_CODE_EXTRA_BODY: '{"proxy_key":"body-secret"}',
    CLAUDE_CODE_EXTRA_METADATA: '{"proxy_key":"metadata-secret"}',
    ANTHROPIC_UNIX_SOCKET: "/run/proxy.sock",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_MANTLE: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "1",
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1",
    CLAUDE_CODE_USE_GATEWAY: "1",
  };

  it.each([true, "gateway"])("leaves the main connection's extras and cloud switches behind (%s)", async (localModel) => {
    for (const [name, value] of Object.entries(MAIN_CONNECTION)) vi.stubEnv(name, value);
    try {
      await place({ localModel }).say();
      for (const name of Object.keys(MAIN_CONNECTION)) expect(started[0]!.env[name], name).toBe("");

      await place().say();
      expect(started[1]!.env).toMatchObject(MAIN_CONNECTION);
    } finally {
      for (const name of Object.keys(MAIN_CONNECTION)) vi.stubEnv(name, "");
    }
  });

  it("says so when the server is gone, never uses the cloud, and recovers", async () => {
    const { say } = place({ localModel: "gateway" });
    useServers({});
    // Twice: the failed session must not swallow the next message.
    for (let i = 0; i < 2; i++) expect(await say()).toContain("`gateway` is not in `modelServers`");
    expect(started).toHaveLength(0);

    useServers({ gateway });
    await say();
    expect(started[0]!.env.ANTHROPIC_BASE_URL).toBe("http://gateway:3001");
  });
});

/** A message as Discord hands it over. Returns what the bot replied to it. */
async function write(channel: object, content: string, more: object = {}) {
  const replies: string[] = [];
  await handleMessage({
    id: `m-${++n}`, type: MessageType.Default, system: false, content, embeds: [], guildId: "servers-guild",
    channelId: (channel as { id: string }).id, channel: { isDMBased: () => false, ...channel },
    author: { id: OPERATOR, bot: false, tag: "op", username: "op", displayName: "op" },
    flags: { has: () => false }, attachments: new Collection(), mentions: { has: () => true },
    react: async () => {}, reply: async (text: string) => void replies.push(text), ...more,
  } as never);
  return replies;
}

/** Post in a channel, where a message opens a thread. */
async function post(content: string, opens = true) {
  const thread = place();
  const channel = place();
  const startThread = async ({ name }: { name: string }) => {
    if (!opens) throw new Error("Missing Permissions");
    return Object.assign(thread.target, { name });
  };
  const replies = await write({ ...channel.target, type: ChannelType.GuildText }, content, { startThread });
  return { ...thread, channel, replies };
}

describe("a [server] prefix", () => {
  it("starts the thread on that server", async () => {
    const thread = await post("[gateway] hello");
    expect(thread.setting()).toBe("gateway");
    await thread.quiet();
    expect(started.map(({ env }) => env.ANTHROPIC_BASE_URL)).toEqual(["http://gateway:3001"]);
  });

  // A message can address the bot through its role, or everyone in the channel.
  it.each([
    ["<@&42> [gateway] hello", "http://gateway:3001"],
    ["<@7> <@&42>[local] hello", "http://localhost:8080"],
    ["<@&42> <@7> [gateway] hello", "http://gateway:3001"],
    ["@everyone [gateway] hello", "http://gateway:3001"],
  ])("counts after a mention: %s", async (content, address) => {
    const thread = await post(content);
    await thread.quiet();
    expect(started.map(({ env }) => env.ANTHROPIC_BASE_URL)).toEqual([address]);
    expect(prompts).toEqual(["[op]: hello"]);
  });

  it("leaves a role in the text alone when no name follows it", async () => {
    await (await post("<@&42> meets at noon, tell <@&43>")).quiet();
    expect(prompts).toEqual(["[op]: <@&42> meets at noon, tell <@&43>"]);
  });

  it("never sends the text to the cloud because the key is missing", async () => {
    vi.stubEnv("MY_KEY", "");
    const thread = await post("[gateway] hello");
    expect(thread.setting()).toBe("gateway");
    await thread.quiet();
    expect(thread.said.join("\n")).toContain("needs `MY_KEY` in .env");
    expect(started).toHaveLength(0);
  });

  it("counts on its own too, for what is said in the thread next", async () => {
    const thread = await post("[gateway]");
    expect(thread.setting()).toBe("gateway");
    await thread.quiet();
    expect(started.map(({ env }) => env.ANTHROPIC_BASE_URL)).toEqual(["http://gateway:3001"]);
  });

  it("keeps the message back when no thread can be opened for it", async () => {
    const { channel, replies } = await post("[gateway] hello", false);
    expect(replies.join()).toMatch(/could not start a thread on `gateway`.*did not pass/);
    expect(sdk.hasLiveSdkSession(channel.id)).toBe(false);
    expect(started).toHaveLength(0);
  });
});

describe("a [server] prefix where no thread is opened", () => {
  const thread = ({ target }: ReturnType<typeof place>, parentId: string | null = null) => ({ ...target, parentId, type: ChannelType.PublicThread });
  const dm = ({ target }: ReturnType<typeof place>) => ({ ...target, guildId: null, type: ChannelType.DM, isDMBased: () => true });

  it.each([
    ["a thread on the main model", thread, {}, "[gateway] secret", "gateway"],
    ["a DM on the main model", dm, {}, "[Gateway] secret", "gateway"],
    ["a thread called by role", thread, {}, "<@&42> [local] secret", "local"],
    ["a thread on another server", thread, { localModel: "big-box" }, "[gateway] secret", "gateway"],
    ["a thread taken off its channel's server", thread, { localModel: false }, "[gateway]", "gateway"],
  ])("keeps the message back in %s", async (_, kind, settings, content, name) => {
    const channel = place({ localModel: "gateway" });
    const here = place(settings);
    const replies = await write(kind(here, "localModel" in settings ? channel.id : null), content);
    expect(replies).toEqual([expect.stringMatching(new RegExp(`did not pass.*\`/local server:${name}\``))]);
    expect(sdk.hasLiveSdkSession(here.id)).toBe(false);
    expect(started).toHaveLength(0);
  });

  it("only takes the prefix off where the conversation is on it", async () => {
    const channel = place({ localModel: "gateway" });
    for (const [here, kind] of [[place({ localModel: "gateway" }), dm], [place(), thread]] as const) {
      expect(await write(kind(here, channel.id), "[gateway] hello")).toEqual([]);
      await here.quiet();
    }
    expect(prompts).toEqual(["[op]: hello", "[op]: hello"]);
    expect(started.map(({ env }) => env.ANTHROPIC_BASE_URL)).toEqual(["http://gateway:3001", "http://gateway:3001"]);
  });

  it("leaves a prefix that is alone, or names no server, as text", async () => {
    const onServer = place({ localModel: "gateway" });
    await write(thread(onServer), "[gateway]");
    await onServer.quiet();
    const onMain = place();
    await write(thread(onMain), "[urgent] hello");
    await onMain.quiet();
    expect(prompts).toEqual(["[op]: [gateway]", "[op]: [urgent] hello"]);
  });

  it("does not answer a question of the agent there either", async () => {
    const here = place();
    const channel = place();
    for (const { id } of [here, channel]) void waitForAnswer(createQuestion({ channelId: id, question: "Which one?" }), 60);
    expect((await write(thread(here), "[gateway] secret")).join()).toContain("/local server:gateway");
    expect(findLiveQuestionForMessage(here.id, OPERATOR)).not.toBeNull();

    // In a channel the message still opens its thread.
    const opened = place();
    await write({ ...channel.target, type: ChannelType.GuildText }, "[gateway] secret", { startThread: async () => opened.target });
    await opened.quiet();
    expect(findLiveQuestionForMessage(channel.id, OPERATOR)).not.toBeNull();
    expect(started.map(({ env }) => env.ANTHROPIC_BASE_URL)).toEqual(["http://gateway:3001"]);

    expect(await write(thread(here), "that one")).toEqual([]);
    expect(findLiveQuestionForMessage(here.id, OPERATOR)).toBeNull();
    cancelQuestionsFor(channel.id);
  });
});

/** Run a slash command and return its replies. */
async function slash(commandName: string, channel: object, options: Record<string, string | undefined>) {
  const replies: Array<{ content: string; ephemeral?: boolean }> = [];
  const reply = async (r: string | { content: string; ephemeral?: boolean }) => void replies.push(typeof r === "string" ? { content: r } : r);
  await handleInteraction({
    commandName, guildId: "servers-guild", channelId: (channel as { id: string }).id, channel, inGuild: () => true,
    user: { id: OPERATOR, tag: "someone", username: "someone", displayName: "someone" },
    options: { getSubcommand: () => options.sub, getString: (name: string) => options[name] ?? null, getAttachment: () => null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true, deferReply: async () => {}, reply, editReply: reply,
  } as never);
  return replies;
}

describe("/thread model:", () => {
  function textChannel() {
    const thread = place();
    const send = vi.fn(async () => ({ id: "starter", startThread: async ({ name }: { name: string }) => Object.assign(thread.target, { name }) }));
    return { ...thread, send, channel: { id: `${thread.id}-channel`, name: "general", type: ChannelType.GuildText, isThread: () => false, send } };
  }

  it("starts a thread on the server", async () => {
    const { channel, setting, quiet } = textChannel();
    const replies = await slash("thread", channel, { prompt: "hello", model: "gateway" });
    expect(replies.at(-1)!.content).toContain("🛰️ gateway");
    expect(setting()).toBe("gateway");
    await quiet();
    expect(started[0]!.env.ANTHROPIC_BASE_URL).toBe("http://gateway:3001");
  });

  it("refuses privately, and posts nothing, while the key is missing", async () => {
    vi.stubEnv("MY_KEY", "");
    const { channel, send } = textChannel();
    const replies = await slash("thread", channel, { prompt: "hello", model: "gateway" });
    expect(replies).toEqual([{ content: expect.stringContaining("needs `MY_KEY` in .env"), ephemeral: true }]);
    expect(send).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
  });
});

it("/model set does not take a server's name for a model of the main connection", async () => {
  const { id } = place();
  const replies = await slash("model", { id, parentId: null, isThread: () => false }, { sub: "set", name: "Gateway" });
  expect(replies.at(-1)!.content).toContain("`/local server:gateway`");
  expect(getSelectedModel()).toBeFalsy();
});

it("a scheduled job does not either, however it is written down", () => {
  const job = (model?: string) => ({
    name: "daily", schedule: { type: "every", intervalMs: 60_000 }, payload: { kind: "agentTurn", message: "hi", ...(model ? { model } : {}) },
  });
  for (const name of ["gateway", " Gateway ", "local"]) {
    const advice = new RegExp(`/local server:${name.trim().toLowerCase()}`);
    expect(() => parseCronJobCreate(job(name)), name).toThrow(advice);
    expect(() => parseCronJobPatch({ payload: job(name).payload }), name).toThrow(advice);
  }
  expect(parseCronJobCreate(job("claude-opus-5-5")).payload).toMatchObject({ model: "claude-opus-5-5" });
  expect(parseCronJobPatch({ payload: job().payload })).toEqual({ payload: job().payload });
});

describe("/local", () => {
  async function local(id: string, options: { mode?: string; server?: string }): Promise<string> {
    const [reply] = await slash("local", { id, parentId: null, isThread: () => false }, options);
    return reply!.content;
  }

  it("turns on the named server, or the local one", async () => {
    const { id, setting } = place();
    expect(await local(id, { server: "gateway" })).toContain("not private");
    expect(setting()).toBe("gateway");
    expect(await local(id, {})).toContain("`gateway` **on** here");
    await local(id, { mode: "on" });
    expect(setting()).toBe(true);
  });

  it("refuses an unknown server or one without its key, and lists the others", async () => {
    const { id, setting } = place();
    expect(await local(id, { server: "nope" })).toContain("Available: `local`, `gateway`, `big-box`");
    vi.stubEnv("MY_KEY", "");
    expect(await local(id, { server: "gateway" })).toMatch(/needs `MY_KEY`.*Available: `local`, `big-box`/);
    expect(setting()).toBeUndefined();
  });

  it("can be turned off after the server is gone", async () => {
    const { id, setting } = place();
    await local(id, { server: "gateway" });
    useServers({});
    expect(await local(id, {})).toContain("not in `modelServers`");
    await local(id, { mode: "off" });
    expect(setting()).toBeUndefined();
  });

  it("offers what can be used, here and in /thread", async () => {
    vi.stubEnv("MY_KEY", "");
    const offered = async (commandName: string, option: string) => {
      let choices: Array<{ name: string; value: string }> = [];
      await handleInteraction({
        commandName, user: { id: OPERATOR }, isAutocomplete: () => true, isButton: () => false, isModalSubmit: () => false,
        options: { getFocused: () => ({ name: option, value: "" }) },
        respond: async (list: typeof choices) => void (choices = list),
      } as never);
      return choices;
    };
    expect((await offered("local", "server")).map((c) => c.value)).toEqual(["local", "big-box"]);
    expect((await offered("thread", "model")).slice(0, 3).map((c) => c.value)).toEqual(["local", "big-box", "auto"]);
  });
});

describe("what Discord gets to see", () => {
  it("is the host of an address, never a key kept in it", async () => {
    for (const baseUrl of ["http://user:url-secret@box:3001", "http://box:3001/url-secret/v1", "http://box:3001?key=url-secret"]) {
      useServers({ box: { ...bigBox, baseUrl } });
      const there = place({ localModel: "box" });
      const said = [await there.say()];
      for (const options of [{}, { server: "box" }]) {
        said.push((await slash("local", { id: there.id, parentId: null, isThread: () => false }, options))[0]!.content);
      }
      for (const text of said) {
        expect(text).toContain("box:3001");
        expect(text).not.toContain("url-secret");
      }
    }
    expect(serverHost({ baseUrl: "url-secret:3001" })).not.toContain("url-secret");
    expect(serverHost({ baseUrl: "url-secret" })).not.toContain("url-secret");
  });

  // What the CLI really says for a server that answers 400 with the path it was asked for.
  const REFUSED = "API Error: 400 Cannot POST /url-secret/v1/messages?beta=true";
  const text = (content: string) => ({ type: "assistant", message: { content: [{ type: "text", text: content }] } });
  const failedTool = (content: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content }] } });

  it.each([
    ["a reply", { says: [text(REFUSED)] }, "API Error: 400 Cannot POST …/v1/messages?beta=true"],
    ["an error at the end of a turn", { error: `${"x".repeat(470)} ${REFUSED}` }, "Cannot POST …"],
    ["a failed tool", { says: [failedTool("no answer from http://box:3001/url-secret/v1")] }, "no answer from http://box:3001…/v1"],
    ["an agent that stops", { dies: "bad address http://user:url-secret@box:3001/url-secret" }, "bad address http://…@box:3001…"],
  ])("is not the address when %s quotes it", async (_, what, shown) => {
    useServers({ box: { ...bigBox, baseUrl: "http://user:url-secret@box:3001/url-secret/v1" } });
    script = what;
    const there = place({ localModel: "box", toolProgress: "verbose" });
    const said = await there.say();
    await vi.waitFor(() => expect(there.said.join("\n")).toContain(shown), { timeout: 5_000 });
    expect(said + there.said.join("\n")).not.toContain("url-sec");
    const logs = await slash("logs", there.target, {});
    expect(JSON.stringify(logs)).not.toContain("url-sec");
  });

  it("is a changed text only for the address of the server it runs on", async () => {
    script = { says: [text(REFUSED)] };
    expect(await place().say()).toContain(REFUSED);
    expect(await place({ localModel: "gateway" }).say()).toContain(REFUSED);
  });

  it("is a key from the address on its own too, but not every word of the address", () => {
    const hide = (baseUrl: string, value: string) => hideAddress(value, { baseUrl });
    expect(hide("http://box:3001/v2/Key12345", "unknown key Key12345, see /v2/models")).toBe("unknown key …, see /v2/models");
    expect(hide("http://box:3001?key=Key12345", "GET /?key=Key12345%2Fv1, key%3DKey12345")).toBe("GET /…%2Fv1, key%3D…");
    expect(hide("http://Key12345@box", "http://Key12345@box/v1 refused")).toBe("http://…@box/v1 refused");
    expect(hide("http://me@box", "tell me@box, or some@example.com")).toBe("tell …@box, or some@example.com");

    const hosted = "https://models.example.com/api/anthropic";
    expect(hide(hosted, `404 for ${hosted}/v1/messages, no route /api/anthropic`)).toBe("404 for https://models.example.com…/v1/messages, no route …");
    for (const reply of ["import x from 'src/api/anthropic/client'", "github.com/api/anthropics", "the anthropic api"]) {
      expect(hide(hosted, reply)).toBe(reply);
    }
    for (const plain of ["http://box:3001", "not an address"]) expect(hide(plain, "a / b ? c : d @ e")).toBe("a / b ? c : d @ e");
  });

  it("is in /model show which server a conversation is on, and what is missing", () => {
    const { id } = place({ localModel: "gateway" });
    const view = () => Object.fromEntries(buildConversationView(id).toJSON().fields!.map((f) => [f.name, f.value]));
    expect(view()).toMatchObject({ Model: "`some-model`\nnot running · on `gateway`", Cost: "gateway, cost not tracked" });
    vi.stubEnv("MY_KEY", "");
    expect(view().Model).toContain("needs `MY_KEY` in .env");
  });
});
