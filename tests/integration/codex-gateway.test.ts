// Codex on a model server that speaks OpenAI's Responses API. The real commands,
// dispatch, sessions and config, with tests/fixtures/codex-app-server.mjs as Codex.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ChannelType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/shared/paths.js", async (original) => {
  const { tmpdir } = await import("node:os");
  return { ...((await original()) as object), DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-gateway-")) };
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
vi.stubEnv("THREAD_AUTO_TITLE", "0");

const { DATA_DIR } = await import("../../src/shared/paths.js");
const { CODEX_HOME } = await import("../../src/providers/codex/install.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { dispatchToSdkSession } = await import("../../src/bot/messages.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const session = await import("../../src/sdk/session.js");

const LOG = path.join(DATA_DIR, "codex.log");
const CONFIG = path.join(DATA_DIR, "config.json");
const FIXTURE = path.resolve("tests/fixtures/codex-app-server.mjs");
vi.stubEnv("CODEX_LOG", LOG);
vi.stubEnv("DISCORDCLAW_CONFIG", CONFIG);

const CHANNEL = "100000000000000010";
const GUILD = "100000000000000011";
const KEY = "Gateway-Key-1";
const ADDRESS = "http://gateway:3001/secret-path/v1";
const server = {
  baseUrl: ADDRESS, protocol: "openai-responses", model: "some-model", apiKey: "${GATEWAY_KEY}", contextTokens: 100_000, emoji: "🛰️",
};

const askedFor = (method: string) =>
  readFileSync(LOG, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.method === method)
    .map(({ params }) => params);
const login = path.join(CODEX_HOME, "auth.json");

function useServer(entry: object = server): void {
  writeFileSync(CONFIG, JSON.stringify({ modelServers: { gateway: entry } }));
  resetAppConfigCache();
}

let next = 0;
function thread(settings: Record<string, unknown> = { localModel: "gateway" }) {
  const id = `1000000000000004${String(next++).padStart(2, "0")}`;
  setChannelConfig(id, { settings, parentId: CHANNEL });
  const sent: string[] = [];
  const target = {
    id, parentId: CHANNEL, guildId: GUILD, sendTyping: async () => {}, members: { add: async () => {} },
    send: async (message: unknown) => {
      sent.push(typeof message === "string" ? message : ((message as { content?: string }).content ?? "[embed]"));
      return { id: "m", edit: async () => {} };
    },
  };
  /** Say something, and return what the thread was shown until it was answered. */
  const ask = async (text: string, userId = OPERATOR) => {
    sent.length = 0;
    await dispatchToSdkSession({
      target, replyTarget: target, text, userId, userName: "op", sessionThreadId: id, channelId: CHANNEL,
      guildId: GUILD, isDM: false, channelName: "general", attachmentNames: [],
    });
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThan(0);
      expect(session.isSdkSessionBusy(id)).toBe(false);
    }, { timeout: 15_000, interval: 20 });
    return sent.join("\n");
  };
  return { id, target, sent, ask, settings: () => getChannelConfig(id)?.settings ?? {} };
}
type Thread = ReturnType<typeof thread>;

async function slash(commandName: string, here: Thread, options: Record<string, string>, copy?: Thread, userId = OPERATOR) {
  const replies: string[] = [];
  const reply = async (said: string | { content: string }) => void replies.push(typeof said === "string" ? said : said.content);
  const parent = {
    id: CHANNEL, name: "general", type: ChannelType.GuildText,
    threads: { create: async ({ name }: { name: string }) => ({ ...copy!.target, name }) },
  };
  await handleInteraction({
    commandName, guildId: GUILD, channelId: here.id, inGuild: () => true,
    channel: { id: here.id, name: "Original", parentId: CHANNEL, parent, type: ChannelType.PublicThread, isThread: () => true },
    user: { id: userId, tag: "someone", username: "someone", displayName: "someone" },
    options: { getSubcommand: () => options.sub, getString: (name: string) => options[name] ?? null, getChannel: () => null, getAttachment: () => null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true, deferReply: async () => {}, reply, editReply: reply,
  } as never);
  return replies.join("\n");
}

const ON_GATEWAY = {
  modelProvider: "threads_harness_gateway",
  config: {
    web_search: "disabled",
    model_providers: {
      threads_harness_gateway: {
        base_url: ADDRESS, wire_api: "responses", env_key: "THREADS_HARNESS_GATEWAY_KEY", requires_openai_auth: false,
      },
    },
  },
};

beforeAll(() => {
  initDb();
  session.ensureSdkDirs();
});
beforeEach(() => {
  vi.stubEnv("CODEX_BIN", FIXTURE);
  vi.stubEnv("GATEWAY_KEY", KEY);
  writeFileSync(LOG, "");
  mkdirSync(CODEX_HOME, { recursive: true });
  writeFileSync(login, JSON.stringify({ OPENAI_API_KEY: "fake" }));
  useServer();
});
afterEach(() => session.stopAllSdkSessions());
afterAll(() => {
  vi.unstubAllEnvs();
  resetAppConfigCache();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("a thread on a Responses server", () => {
  it("is answered by Codex, which needs no sign-in of its own", async () => {
    rmSync(CODEX_HOME, { recursive: true, force: true });
    const t = thread();
    const seen = await t.ask("hello");
    expect(seen).toContain("answer to [op]: hello");
    expect(seen).toContain("🛰️");
    expect(seen).toContain("gateway:3001");
    expect(seen).toMatch(/📊 .*gateway, cost not tracked/);
    expect(t.settings()).toMatchObject({ provider: "codex", server: "gateway", sdkSessionId: "gateway-1" });

    const [start] = askedFor("thread/start");
    expect(start).toMatchObject({ model: "some-model", ...ON_GATEWAY });
    expect(start.config.model_context_window).toBe(100_000);
  });

  it("tells Codex the address where no other user of the machine can read it, and gives it the key by the environment", async () => {
    await thread().ask("hello");
    expect(JSON.stringify(askedFor("process/start"))).not.toMatch(/gateway|secret-path/);
    expect(askedFor("process/gatewayKey")).toEqual([KEY]);
    expect(JSON.stringify(askedFor("thread/start"))).not.toContain(KEY);
  });

  it("shows neither the key nor the path when the server's error has them, and does not ask to sign in", async () => {
    const seen = await thread().ask("no key");
    expect(seen).toContain("401 bad key … for http://gateway:3001…/v1/responses");
    expect(seen).not.toContain("codex:setup");
  });

  it("goes on there after a break", async () => {
    const t = thread();
    await t.ask("hello");
    await session.stopAllSdkSessions();
    expect(await t.ask("again")).toContain("answer to [op]: again");
    expect(askedFor("thread/resume")).toEqual([expect.objectContaining({ threadId: "gateway-1", model: "some-model" })]);
    expect(askedFor("thread/resume")[0]).toMatchObject(ON_GATEWAY);
  });

  it("is not sent an effort, which its model may not know", async () => {
    setChannelConfig(CHANNEL, { settings: { effort: "high" } });
    await thread().ask("hello");
    setChannelConfig(CHANNEL, { settings: {} });
    expect(askedFor("turn/start")).toHaveLength(1);
    expect(askedFor("turn/start")[0].effort).toBeUndefined();
    expect(askedFor("model/list")).toEqual([]);
  });

  it("goes on with another model of the server when the config names one", async () => {
    const t = thread();
    await t.ask("hello");
    useServer({ ...server, model: "other-model" });
    await slash("model", t, { sub: "set", name: "gateway" });
    await t.ask("again");
    // A new start, in the same conversation: what else the entry says now counts as well.
    expect(askedFor("process/start")).toHaveLength(2);
    expect(askedFor("thread/resume")).toEqual([expect.objectContaining({ threadId: "gateway-1", model: "other-model" })]);
  });

  it("can be forked, and the copy stays there", async () => {
    const t = thread();
    await t.ask("hello");
    const copy = thread({});
    await slash("fork", t, {}, copy);
    expect(askedFor("thread/fork")).toEqual([expect.objectContaining({ threadId: "gateway-1" })]);
    expect(askedFor("thread/fork")[0]).toMatchObject(ON_GATEWAY);
    expect(copy.settings()).toMatchObject({ localModel: "gateway", server: "gateway", sdkSessionId: "gateway-1-copy" });
    expect(await copy.ask("hello copy")).toContain("answer to [op]: hello copy");
  });

  it("does not show the address when a fork fails", async () => {
    const t = thread();
    await t.ask("hello");
    vi.stubEnv("CODEX_REFUSES_FORKS", "1");
    const seen = await slash("fork", t, {});
    vi.stubEnv("CODEX_REFUSES_FORKS", "");
    expect(seen).toContain("Couldn't fork this thread: bad config");
    expect(seen).toContain("http://gateway:3001…");
    expect(seen).not.toContain("secret-path");
  });
});

describe("moving a thread", () => {
  /** Each new one is tried out first, in a conversation of its own. */
  const inThread = (method: string) => askedFor(method).filter(({ ephemeral }) => !ephemeral);

  it("from OpenAI to the server and back begins there with the text, and finds the old conversation again", async () => {
    const t = thread({ threadModel: "codex/gpt-test" });
    await t.ask("the word is marzipan");
    expect(askedFor("thread/start")[0].modelProvider).toBeUndefined();
    expect(askedFor("process/gatewayKey")).toEqual([null]);

    expect(await slash("model", t, { sub: "set", name: "gateway" })).toContain("the server `gateway`");
    await t.ask("which word?");
    expect(inThread("thread/start")[1]).toMatchObject(ON_GATEWAY);
    const [, trial, second] = askedFor("turn/start");
    expect(trial.input[0].text).toBe("Reply with the single word OK.");
    expect(second.input[0].text).toContain("the word is marzipan");

    await slash("model", t, { sub: "set", name: "codex/gpt-test" });
    await t.ask("and now?");
    const [back] = askedFor("thread/resume");
    expect(back.threadId).toBe("thread-1");
    expect(back.modelProvider).toBeUndefined();
    expect(back.config.model_providers).toBeUndefined();
  });
});

describe("who may use it", () => {
  it("is everybody on the allowlist, also while Codex itself is on one person's plan", async () => {
    writeFileSync(login, JSON.stringify({ tokens: { access_token: "fake" } }));
    expect(await thread().ask("hello", FRIEND)).toContain("answer to [op]: hello");
    const own = thread({ threadModel: "codex/gpt-test" });
    expect(await own.ask("hello", FRIEND)).not.toContain("answer to");
  });
});

describe("while Codex is not installed", () => {
  it("says so, and the message goes to nobody else", async () => {
    vi.stubEnv("CODEX_BIN", path.join(DATA_DIR, "nothing-here"));
    const seen = await thread().ask("hello");
    expect(seen).toContain("`gateway` needs Codex. Run `npm run codex:setup -- --no-login`");
    expect(askedFor("process/start")).toEqual([]);
    const t = thread({});
    expect(await slash("model", t, { sub: "set", name: "gateway" })).toContain("needs Codex");
    expect(t.settings()).toEqual({});
  });
});
