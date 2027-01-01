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
const envFile = join(dir, "bot.env");
vi.stubEnv("DOTENV_CONFIG_PATH", envFile);
writeFileSync(envFile, "OLD_KEY=at-start\n");
vi.stubEnv("OLD_KEY", "at-start");
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "cloud-secret");
for (const name of ["BASE_URL", "MODEL", "CONTEXT", "MAX_OUTPUT", "LEAN"]) vi.stubEnv(`LOCAL_LLM_${name}`, "");

/** Options of every child that was started. */
const started: Array<{ env: Record<string, string>; settings?: { env?: Record<string, string> }; tools?: unknown; systemPrompt?: unknown }> = [];
/** What they were told. */
const prompts: string[] = [];
/** What a child does with a message before its turn ends, and the error that turn ends with. */
let script: { says?: unknown[]; error?: string; dies?: string } = {};
/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => undefined }));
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
const { switchConversation } = await import("../../src/bot/model-switch.js");
const { buildConversationView } = await import("../../src/bot/model-show.js");
const { PROVIDERS } = await import("../../src/providers/registry.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { getModelServer, hideAddress, isSameServer, listModelServers, resolveServerName, serverAgent, serverCost, serverHost, serverProblem } = await import(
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
/** A provider with several models behind one address and one key. */
const host = {
  baseUrl: "https://api.example.com/v2/ai/anthropic", model: "org/Flash-5.3", apiKey: "${MY_KEY}", contextTokens: 1_000_000, description: "hosted",
  models: { "pro-5.3": { model: "org/Pro-5.3", description: "for hard work" }, small: { model: "org/Small", contextTokens: 64_000, maxOutputTokens: 4096 } },
};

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
      baseUrl: "http://x", protocol: "anthropic", model: "m", contextTokens: 32768, maxOutputTokens: 8192, emoji: "🔌", description: "", models: {},
    });
  });

  it("takes more models of the same server, under names that can be typed", () => {
    expect(parse("mine", host)).not.toThrow();
    for (const name of ["Pro", "org/pro", "a b", ""]) expect(parse("mine", { ...host, models: { [name]: { model: "m" } } }), name).toThrow();
    // The address and the key are the server's.
    expect(parse("mine", { ...host, models: { pro: { model: "m", baseUrl: "http://elsewhere" } } })).toThrow();
    expect(parse("mine", { ...host, models: { pro: {} } })).toThrow();
  });

  it("rejects names that cannot be typed, bad addresses and typos", () => {
    for (const name of ["Big", "a", "my server", "-x"]) expect(parse(name, bigBox), name).toThrow();
    expect(parse("mine", { ...bigBox, baseUrl: "gateway:3001" })).toThrow();
    expect(parse("mine", { ...bigBox, key: "k" })).toThrow();
    expect(parse("mine", { ...bigBox, protocol: "openai" })).toThrow();
  });

  it("rejects names that already mean something", () => {
    const taken = ["local", "auto", "router", "opus", "sonnet", "haiku", "fable", "mythos", ...PROVIDERS.map(({ id }) => id)];
    for (const name of taken) expect(parse(name, bigBox), name).toThrow();
  });
});

describe("a server with several models", () => {
  beforeEach(() => useServers({ host, gateway }));

  it("has each of them in the list, the usual one under the server's own name", () => {
    expect(listModelServers().map(({ name, model }) => [name, model])).toEqual([
      ["local", "local-model"], ["host", "org/Flash-5.3"], ["host/pro-5.3", "org/Pro-5.3"], ["host/small", "org/Small"], ["gateway", "some-model"],
    ]);
    expect(resolveThreadModelChoice("Host/Pro-5.3", [])).toEqual({ kind: "server", name: "host/pro-5.3" });
  });

  it("gives a model what it does not say itself", () => {
    const shared = { baseUrl: "https://api.example.com/v2/ai/anthropic", apiKey: "gateway-key", emoji: "🔌" };
    expect(getModelServer("host/pro-5.3")).toMatchObject({ ...shared, contextTokens: 1_000_000, maxOutputTokens: 8192, lean: false, description: "for hard work" });
    expect(getModelServer("host/small")).toMatchObject({ ...shared, contextTokens: 64_000, maxOutputTokens: 4096, lean: true, description: "hosted" });
    expect(getModelServer("host/small")).not.toHaveProperty("models");
  });

  it("never takes a model it does not have for plain text, which would go to the cloud", () => {
    expect(resolveThreadModelChoice("host/gone", ["claude-opus-5-5"])).toEqual({ kind: "server", name: "host/gone" });
    expect(serverProblem("host/gone")).toBe("Model server `host` has no `gone` under `models` in data/config.json.");
    expect(serverProblem("host/toString")).toContain("has no `toString`");
    expect(serverProblem("host/")).toContain("has no ``");
    expect(serverProblem("nobody/pro")).toContain("not in `modelServers`");
    expect(resolveThreadModelChoice("nobody/pro", [])).toBeUndefined();
  });

  it("leaves a proxy its own ids that begin with the name of a server without `models`", () => {
    expect(resolveThreadModelChoice("gateway/gpt-x", ["gateway/gpt-x"])).toEqual({ kind: "model", id: "gateway/gpt-x" });
    const payload = { kind: "agentTurn", message: "hi", model: "gateway/gpt-x" };
    expect(parseCronJobPatch({ payload })).toEqual({ payload });
    expect(() => parseCronJobPatch({ payload: { ...payload, model: "host/gone" } })).toThrow("is a model server");
  });

  it("is read by the same people with each of its models, and by nobody else", () => {
    for (const other of ["host", "host/small"]) expect(isSameServer("host/pro-5.3", other), other).toBe(true);
    for (const other of ["gateway", "local", "hos", undefined]) expect(isSameServer("host/pro-5.3", other), other).toBe(false);
    expect(isSameServer(undefined, undefined)).toBe(true);
  });

  it("moves a thread to another of its models without a word about new readers", async () => {
    const { id, say } = place({ localModel: "host" });
    await say();
    const said = await switchConversation({ channelId: id, parentId: null }, OPERATOR, "host/pro-5.3");
    expect(said).toContain("org/Pro-5.3 · host/pro-5.3");
    expect(said).not.toContain("now goes to");
    expect(await switchConversation({ channelId: id, parentId: null }, OPERATOR, "gateway")).toContain("now goes to the server `gateway`");
  });

  it("takes a typed line of the list for the model it names, and says when there is none", async () => {
    const { id, setting } = place();
    const type = (line: string) => switchConversation({ channelId: id, parentId: null }, OPERATOR, line);
    expect(await type("org/Pro-5.3 · host/gone")).toContain("`host` has no `gone`");
    expect(setting()).toBeUndefined();
    await type("org/Pro-5.3 · host/pro-5.3 (for hard work)");
    expect(setting()).toBe("host/pro-5.3");
  });

  it("runs a session on the model that was chosen", async () => {
    const said = await place({ localModel: "host/pro-5.3" }).say();
    expect(said).toContain("running on host/pro-5.3, `org/Pro-5.3` (api.example.com)");
    expect(started[0]!.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.example.com/v2/ai/anthropic", ANTHROPIC_AUTH_TOKEN: "gateway-key", ANTHROPIC_MODEL: "org/Pro-5.3",
    });
  });
});

describe("a key in .env", () => {
  const keyed = (name: string) => ({ gateway: { ...gateway, apiKey: `\${${name}}` } });
  afterEach(() => writeFileSync(envFile, "OLD_KEY=at-start\n"));

  it("counts without a restart: added, changed and taken out", () => {
    useServers(keyed("NEW_KEY"));
    expect(serverProblem("gateway")).toBe("Model server `gateway` needs `NEW_KEY` in .env.");
    writeFileSync(envFile, "OLD_KEY=changed\nNEW_KEY=added\n");
    expect(getModelServer("gateway").apiKey).toBe("added");
    useServers(keyed("OLD_KEY"));
    expect(getModelServer("gateway").apiKey).toBe("changed");
    writeFileSync(envFile, "");
    expect(serverProblem("gateway")).toContain("needs `OLD_KEY`");
  });

  it("does not replace one that was set elsewhere", () => {
    writeFileSync(envFile, "MY_KEY=from-file\n");
    useServers({ gateway });
    expect(getModelServer("gateway").apiKey).toBe("gateway-key");
  });

  it("lets a thread go to the server and back while the bot runs", async () => {
    useServers(keyed("NEW_KEY"));
    const { id, say, setting } = place();
    const here = { channelId: id, parentId: null };
    await say("first");
    expect(started.at(-1)!.env.ANTHROPIC_AUTH_TOKEN).toBe("cloud-secret");
    expect(await switchConversation(here, OPERATOR, "gateway")).toContain("needs `NEW_KEY` in .env");
    expect(setting()).toBeUndefined();

    writeFileSync(envFile, "NEW_KEY=added\n");
    expect(await switchConversation(here, OPERATOR, "gateway")).toContain("some-model · gateway");
    await say("second");
    expect(started.at(-1)!.env).toMatchObject({ ANTHROPIC_MODEL: "some-model", ANTHROPIC_AUTH_TOKEN: "added" });

    await switchConversation(here, OPERATOR, "claude-opus-5-5");
    await say("third");
    expect(started.at(-1)!.env.ANTHROPIC_AUTH_TOKEN).toBe("cloud-secret");
    expect(started).toHaveLength(3);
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
    expect(serverProblem("gateway")).toMatch(/`gateway` needs `MY_KEY` in \.env/);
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

  it("gives the conversation to the agent that speaks the server's API", () => {
    useServers({ gateway, responses: { ...bigBox, protocol: "openai-responses" } });
    const agents = ["local", "gateway", "responses", "gone"].map((name) => serverAgent(name).id);
    expect(agents).toEqual(["claude", "claude", "codex", "claude"]);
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
    expect(JSON.stringify(started[0]!.systemPrompt)).toContain("the model `some-model`");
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
    ["a thread on the server, for a model it does not have", thread, { localModel: "host" }, "[host/gone] secret", "host/gone"],
    ["a thread taken off its channel's server", thread, { localModel: false }, "[gateway]", "gateway"],
  ])("keeps the message back in %s", async (_, kind, settings, content, name) => {
    useServers({ gateway, "big-box": bigBox, host });
    const channel = place({ localModel: "gateway" });
    const here = place(settings);
    const replies = await write(kind(here, "localModel" in settings ? channel.id : null), content);
    expect(replies).toEqual([expect.stringMatching(new RegExp(`did not pass.*\`/thread model:${name}\``))]);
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
    expect((await write(thread(here), "[gateway] secret")).join()).toContain("/thread model:gateway");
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
    expect(replies.at(-1)!.content).toContain("🛰️ `some-model · gateway`");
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

describe("an entry that changes while a thread is on the server", () => {
  const changed = { ...gateway, efforts: ["low"] };
  const levels = () => started.map(({ settings }) => settings!.env!.CLAUDE_CODE_EFFORT_LEVEL);

  it("counts from the next message on, in the same conversation", async () => {
    const { id, say } = place({ localModel: "gateway" });
    await say();
    await say();
    expect(started).toHaveLength(1);
    useServers({ gateway: changed });
    await say();
    expect(levels()).toEqual(["", "low"]);
    expect(started[1]).toMatchObject({ resume: "transcript" });
    expect(getChannelConfig(id)!.settings).toMatchObject({ server: "gateway" });

    vi.stubEnv("MY_KEY", "new-key");
    await say();
    expect(started.at(-1)!.env.ANTHROPIC_API_KEY).toBe("new-key");
  });

  it("counts for /effort too, which closes what has the old one", async () => {
    const { id, say } = place({ localModel: "gateway" });
    await say();
    useServers({ gateway: changed });
    await sdk.applySdkTuning();
    expect(sdk.hasLiveSdkSession(id)).toBe(false);
  });

  it("is a new start for /model set as well, when the model is another one", async () => {
    const { id, say } = place({ localModel: "gateway" });
    await say();
    useServers({ gateway: { ...changed, model: "next-model" } });
    await switchConversation({ channelId: id, parentId: null }, OPERATOR, "gateway");
    await say();
    expect(started.at(-1)!.env.ANTHROPIC_MODEL).toBe("next-model");
    expect(levels()).toEqual(["", "low"]);
  });
});

it("/model set where:everywhere does not take a server's name for a model of the main connection", async () => {
  const { id } = place();
  const replies = await slash("model", { id, parentId: null, isThread: () => false }, { sub: "set", name: "Gateway", where: "everywhere" });
  expect(replies.at(-1)!.content).toContain("`/thread model:gateway`");
  expect(getSelectedModel()).toBeFalsy();
});

it("a scheduled job does not either, however it is written down", () => {
  const job = (model?: string) => ({
    name: "daily", schedule: { type: "every", intervalMs: 60_000 }, payload: { kind: "agentTurn", message: "hi", ...(model ? { model } : {}) },
  });
  for (const name of ["gateway", " Gateway ", "local"]) {
    const advice = new RegExp(`/thread model:${name.trim().toLowerCase()}`);
    expect(() => parseCronJobCreate(job(name)), name).toThrow(advice);
    expect(() => parseCronJobPatch({ payload: job(name).payload }), name).toThrow(advice);
  }
  expect(parseCronJobCreate(job("claude-opus-5-5")).payload).toMatchObject({ model: "claude-opus-5-5" });
  expect(parseCronJobPatch({ payload: job().payload })).toEqual({ payload: job().payload });
});

it("offers the servers that can be used in /thread", async () => {
  vi.stubEnv("MY_KEY", "");
  let choices: Array<{ name: string; value: string }> = [];
  await handleInteraction({
    commandName: "thread", user: { id: OPERATOR }, isAutocomplete: () => true, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    options: { getFocused: () => ({ name: "model", value: "" }) },
    respond: async (list: typeof choices) => void (choices = list),
  } as never);
  expect(choices.slice(0, 3).map((c) => c.value)).toEqual(["auto", "local", "big-box"]);
  expect(choices[2]!.name).toBe("big · big-box");
  expect(choices.map((c) => c.name)).toContain("opus-5-5 · Claude (proxy)");
});

describe("what Discord gets to see", () => {
  it("is the host of an address, never a key kept in it", async () => {
    for (const baseUrl of ["http://user:url-secret@box:3001", "http://box:3001/url-secret/v1", "http://box:3001?key=url-secret"]) {
      useServers({ box: { ...bigBox, baseUrl } });
      const there = place({ localModel: "box" });
      const said = await there.say();
      expect(said).toContain("box:3001");
      expect(said).not.toContain("url-secret");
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
    const there = place({ localModel: "box" });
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

  it("is not the server's own key, unless that is just a word", () => {
    const hide = (apiKey: string, value: unknown) => hideAddress(value, { baseUrl: "http://box:3001", apiKey });
    expect(hide("Key-12345", { detail: ["401: Key-12345 is not known"] })).toEqual({ detail: ["401: … is not known"] });
    for (const plain of ["anything", "sk-local", "none"]) expect(hide(plain, `use ${plain} here`)).toBe(`use ${plain} here`);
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
    expect(view()).toMatchObject({ Model: "`some-model · gateway`\nnot running · on `gateway`", Cost: "gateway, cost not tracked" });
    vi.stubEnv("MY_KEY", "");
    expect(view().Model).toContain("needs `MY_KEY` in .env");
  });
});
