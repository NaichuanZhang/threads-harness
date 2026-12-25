// Model servers from data/config.json: what the config accepts, how a server is
// chosen, and what a session gets. Real config, commands and sessions; only the
// Agent SDK's query() and the Discord objects are stand-ins.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const dir = mkdtempSync(join(tmpdir(), "model-servers-"));
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://cloud:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "cloud-secret");
vi.stubEnv("MY_KEY", "gateway-key");

/** Options of every child that was started. */
const started: Array<{ env: Record<string, string>; tools?: unknown }> = [];
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: (typeof started)[number] }) => {
    started.push(options);
    const base = { session_id: "transcript", parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...base, model: options.env.ANTHROPIC_MODEL, tools: [], capabilities: [] };
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {}, applyFlagSettings: async () => {} });
  },
}));

const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { getModelServer, listModelServers, resolveServerName, serverCost } = await import("../../src/shared/local-model.js");
const { applyThreadModelChoice, pinnedModel, resolveThreadModelChoice } = await import("../../src/shared/thread-model.js");
const sdk = await import("../../src/sdk/session.js");

const gateway = { baseUrl: "http://gateway:3001/v1", model: "some-model", apiKey: "${MY_KEY}", emoji: "🛰️", description: "not private" };
const bigBox = { baseUrl: "http://big-box:8080", model: "big", contextTokens: 131072 };

function useServers(modelServers: Record<string, unknown>): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ modelServers }));
  resetAppConfigCache();
}

beforeAll(() => initDb());
beforeEach(() => {
  started.length = 0;
  useServers({ gateway, "big-box": bigBox });
});
afterEach(async () => {
  vi.stubEnv("MY_KEY", "gateway-key");
  await sdk.stopAllSdkSessions();
});
afterAll(() => {
  vi.unstubAllEnvs();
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

  it("rejects names that already mean something or cannot be typed, bad addresses and typos", () => {
    for (const name of ["local", "auto", "opus", "Big", "a", "my server"]) expect(parse(name, bigBox), name).toThrow();
    expect(parse("mine", { ...bigBox, baseUrl: "gateway:3001" })).toThrow();
    expect(parse("mine", { ...bigBox, key: "k" })).toThrow();
  });
});

describe("choosing a server", () => {
  it("offers every server that can be used, the local one first", () => {
    expect(listModelServers().map((s) => s.name)).toEqual(["local", "gateway", "big-box"]);
    expect(resolveThreadModelChoice("Gateway", [])).toEqual({ kind: "server", name: "gateway" });
  });

  it("does not offer one whose key is not set, and says what is missing", () => {
    vi.stubEnv("MY_KEY", "");
    expect(listModelServers().map((s) => s.name)).toEqual(["local", "big-box"]);
    expect(resolveThreadModelChoice("gateway", ["claude-opus-5-5"])).toBeUndefined();
    expect(() => getModelServer("gateway")).toThrow("needs MY_KEY in .env");
    expect(() => getModelServer("toString")).toThrow("not in `modelServers`");
  });

  it("is lean on a small context unless the entry says otherwise", () => {
    expect(getModelServer("gateway").lean).toBe(true);
    expect(getModelServer("big-box").lean).toBe(false);
    useServers({ "big-box": { ...bigBox, lean: true } });
    expect(getModelServer("big-box").lean).toBe(true);
  });

  it("resolves thread first, then parent", () => {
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
/** Send one message to a channel and return what the bot said. */
async function talk(id: string): Promise<string> {
  const said: string[] = [];
  const send = async (m: unknown) => {
    said.push(typeof m === "string" ? m : ((m as { content?: string }).content ?? ""));
    return { id: "m", edit: async () => {} };
  };
  sdk.submitToSdkSession(
    { id, parentId: null, guildId: "servers-guild", send, sendTyping: async () => {} } as never,
    { text: "hello", userId: OPERATOR, userName: "someone" },
  );
  await vi.waitFor(() => {
    expect(said.length).toBeGreaterThan(0);
    expect(sdk.isSdkSessionBusy(id)).toBe(false);
  }, { timeout: 10_000 });
  return said.join("\n");
}

describe("a session on a server", () => {
  it("gets the server's address, model and key, never the cloud's", async () => {
    const id = `servers-${++n}`;
    setChannelConfig(id, { settings: { localModel: "gateway" } });
    const said = await talk(id);
    expect(said).toContain("🛰️ running on gateway");
    expect(started).toHaveLength(1);
    expect(started[0]!.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://gateway:3001",
      ANTHROPIC_MODEL: "some-model",
      ANTHROPIC_API_KEY: "gateway-key",
      ANTHROPIC_AUTH_TOKEN: "gateway-key",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "32768",
    });
    expect(JSON.stringify(started[0]!.env)).not.toContain("cloud-secret");
  });

  it("says so when the server is gone, never uses the cloud, and recovers", async () => {
    const id = `servers-${++n}`;
    setChannelConfig(id, { settings: { localModel: "gateway" } });
    useServers({});
    // Twice: the failed session must not swallow the next message.
    for (let i = 0; i < 2; i++) expect(await talk(id)).toContain('Model server "gateway" is not in `modelServers`');
    expect(started).toHaveLength(0);

    useServers({ gateway });
    await talk(id);
    expect(started[0]!.env.ANTHROPIC_BASE_URL).toBe("http://gateway:3001");
  });
});

describe("/local", () => {
  async function local(id: string, options: { mode?: string; server?: string }): Promise<string> {
    let content = "";
    await handleInteraction({
      commandName: "local", guildId: "servers-guild", channelId: id,
      user: { id: OPERATOR, tag: "someone" },
      channel: { id, parentId: null, isThread: () => false },
      options: { getString: (name: "mode" | "server") => options[name] ?? null },
      isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
      isChatInputCommand: () => true,
      reply: async (r: { content: string }) => void (content = r.content),
    } as never);
    return content;
  }
  const stored = (id: string) => getChannelConfig(id)?.settings.localModel;

  it("turns on the named server, or the local one", async () => {
    const id = `servers-${++n}`;
    expect(await local(id, { server: "gateway" })).toContain("not private");
    expect(stored(id)).toBe("gateway");
    expect(await local(id, {})).toContain("`gateway` **on** here");
    await local(id, { mode: "on" });
    expect(stored(id)).toBe(true);
  });

  it("refuses an unknown server and lists the ones there are", async () => {
    const id = `servers-${++n}`;
    expect(await local(id, { server: "nope" })).toContain("Available: `local`, `gateway`, `big-box`");
    expect(stored(id)).toBeUndefined();
  });

  it("can be turned off after the server is gone", async () => {
    const id = `servers-${++n}`;
    await local(id, { server: "gateway" });
    useServers({});
    expect(await local(id, {})).toContain("not in `modelServers`");
    await local(id, { mode: "off" });
    expect(stored(id)).toBeUndefined();
  });
});
