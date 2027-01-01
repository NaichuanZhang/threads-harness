// `modelList`: the models a server lists itself, next to those in data/config.json.
// Real config, commands, messages and sessions. Stand-ins: the server's list, the
// Agent SDK's query() and the Discord objects.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Collection, MessageType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const dir = mkdtempSync(join(tmpdir(), "server-lists-"));
const envFile = join(dir, "bot.env");
writeFileSync(envFile, "");
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
vi.stubEnv("DOTENV_CONFIG_PATH", envFile);
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "cloud-secret");
for (const name of ["BASE_URL", "MODEL", "CONTEXT", "MAX_OUTPUT", "LEAN"]) vi.stubEnv(`LOCAL_LLM_${name}`, "");

/** The environment of every child that was started. */
const started: Array<Record<string, string>> = [];
/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => undefined }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { env: Record<string, string> } }) => {
    started.push(options.env);
    const base = { session_id: "transcript", parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...base, model: options.env.ANTHROPIC_MODEL, tools: [], capabilities: [] };
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok", usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0 };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {}, applyFlagSettings: async () => {} });
  },
}));

const LIST = "https://api.example.com/v2/ai/models";
/** As a provider of open models lists them, with some it only passes on and some that only speak. */
const LISTED = [
  { id: "org/Flash-5.3", object: "model", owned_by: "Host", task: "text-generation", context_length: 1_048_576, max_completion_tokens: 64_000 },
  { id: "org/Pro-5.3", object: "model", owned_by: "Host", task: "text-generation", context_length: 1_000_000, max_completion_tokens: 131_072 },
  { id: "Lab/Tiny-2B", object: "model", owned_by: "host", task: "text-to-text", context_length: 100_000, max_completion_tokens: null },
  { id: "lab/Voice-1", object: "model", owned_by: "Host", task: "speech-to-speech", context_length: 8192 },
  { id: "other/gpt-x", object: "model", owned_by: "other", task: "text generation", context_length: 400_000 },
];
let lists: Record<string, unknown> = {};
let asked: Array<{ url: string; headers: Headers }> = [];
vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
  if (!(String(url) in lists)) return new Response(JSON.stringify({ data: [] }), { status: String(url).startsWith("http://127.0.0.1:9") ? 200 : 404 });
  asked.push({ url: String(url), headers: new Headers(init?.headers) });
  const list = lists[String(url)];
  if (list instanceof Error) throw list;
  return list instanceof Response ? list.clone() : new Response(JSON.stringify(list), { status: 200 });
});

const { getChannelConfig, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { handleMessage, setMessageClient } = await import("../../src/bot/messages.js");
const { choicesForThread, choicesHere, choicesForJob } = await import("../../src/bot/model-choices.js");
const { switchConversation } = await import("../../src/bot/model-switch.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const local = await import("../../src/shared/local-model.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const serverLists = await import("../../src/shared/server-lists.js");
const { refreshServerLists, resetServerLists } = await import("../../src/shared/server-list-refresh.js");
const { parseServerPrefix, resolveThreadModelChoice } = await import("../../src/shared/thread-model.js");
const sdk = await import("../../src/sdk/session.js");

const FILE = join(DATA_DIR, "model-lists.json");
const host = {
  baseUrl: "https://api.example.com/v2/ai/anthropic", model: "org/Flash-5.3", apiKey: "${HOST_KEY}",
  contextTokens: 900_000, maxOutputTokens: 60_000, description: "hosted", emoji: "🛰️",
  modelList: { url: LIST, ownedBy: "Host" },
};

function useServers(modelServers: Record<string, unknown>): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ modelServers }));
  resetAppConfigCache();
}
/** As after a restart: only the file is left. */
const forget = () => resetServerLists();
const errorsLogged = () =>
  (getDb().prepare("SELECT message FROM application_log WHERE level = 'warn' AND category = 'models'").all() as { message: string }[]).map((r) => r.message);

beforeAll(() => {
  initDb();
  setMessageClient({ user: { id: "bot1" } } as never);
});
beforeEach(async () => {
  started.length = 0;
  asked = [];
  lists = { [LIST]: { object: "list", data: LISTED } };
  vi.stubEnv("HOST_KEY", "host-secret-1");
  useServers({ host });
  rmSync(FILE, { force: true });
  forget();
});
afterEach(() => sdk.stopAllSdkSessions());
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetAppConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("modelList in the config", () => {
  const parse = (modelList: unknown) => parseAppConfig({ modelServers: { mine: { baseUrl: "http://x", model: "m", modelList } } }).modelServers.mine!.modelList;

  it("is off unless it is there, and `true` is the usual address", () => {
    expect(parse(undefined)).toBeUndefined();
    expect(parse(false)).toBeUndefined();
    expect(parse(true)).toEqual({});
    expect(parse({ ownedBy: "me" })).toEqual({ ownedBy: "me" });
    for (const wrong of ["yes", { url: "not an address" }, { url: "file:///etc/passwd" }, { owner: "me" }]) expect(() => parse(wrong)).toThrow();
  });
});

describe("asking a server for its models", () => {
  it("sends its own key, and nobody else's, to the address in the config", async () => {
    await refreshServerLists();
    expect(asked.map(({ url }) => url)).toEqual([LIST]);
    expect(asked[0]!.headers.get("authorization")).toBe("Bearer host-secret-1");
    expect(asked[0]!.headers.get("x-api-key")).toBe("host-secret-1");
    expect(JSON.stringify([...asked[0]!.headers])).not.toContain("cloud-secret");
  });

  it("asks below the server's address when no other is given, and sends no made-up key", async () => {
    const usual = "http://box:8080/v1/models";
    lists = { [usual]: { data: [{ id: "a" }] } };
    useServers({ box: { baseUrl: "http://box:8080/v1", model: "m", modelList: true } });
    await refreshServerLists();
    expect(asked.map(({ url }) => url)).toEqual([usual]);
    expect(asked[0]!.headers.has("authorization")).toBe(false);
    expect(local.listListedServers().map(({ name }) => name)).toEqual(["box/a"]);
  });

  it("asks nobody who has no `modelList`, or whose key is missing", async () => {
    vi.stubEnv("HOST_KEY", "");
    const { modelList: _, ...plain } = host;
    useServers({ host, plain });
    await refreshServerLists({ force: true });
    expect(asked).toEqual([]);
  });

  it("asks again only after a while, at once when told to, and once for many", async () => {
    await Promise.all([refreshServerLists(), refreshServerLists(), refreshServerLists({ force: true })]);
    await refreshServerLists();
    expect(asked).toHaveLength(1);
    await refreshServerLists({ force: true });
    expect(asked).toHaveLength(2);
  });

  it("keeps the last list when the server fails, and says so without the address or the key", async () => {
    await refreshServerLists();
    for (const failure of [new Response("no", { status: 503 }), new Error(`cannot reach ${LIST}?key=host-secret-1`), { data: [] }, { error: "x" }]) {
      lists = { [LIST]: failure };
      await refreshServerLists({ force: true });
      expect(local.getModelServer("host/org/Pro-5.3").contextTokens).toBe(1_000_000);
    }
    const said = errorsLogged().join("\n");
    expect(said).toContain("`host`");
    expect(said).toContain("503");
    expect(said).not.toContain("host-secret-1");
    expect(said).not.toContain("/v2/ai/models");
  });

  it("says when `ownedBy` leaves nothing", async () => {
    useServers({ host: { ...host, modelList: { url: LIST, ownedBy: "nobody" } } });
    await refreshServerLists();
    expect(errorsLogged().join("\n")).toContain("`ownedBy`");
  });

  it("reads what other servers call the same things, and drops what is no usable id", () => {
    const read = (entry: object) => serverLists.parseServerList({ data: [{ id: "m", ...entry }] });
    expect(read({ mode: "chat", max_input_tokens: 200_000, max_output_tokens: 8000 })).toEqual([{ id: "m", contextTokens: 200_000, maxOutputTokens: 8000 }]);
    expect(read({ context_window: 131_072, max_completion_tokens: 32_768 })).toEqual([{ id: "m", contextTokens: 131_072, maxOutputTokens: 32_768 }]);
    expect(read({ max_model_len: 4096 })).toEqual([{ id: "m", contextTokens: 4096 }]);
    expect(read({ context_length: "many", max_completion_tokens: -1, owned_by: 7 })).toEqual([{ id: "m" }]);
    for (const kind of ["embedding", "image_generation", "speech-to-text"]) expect(read({ mode: kind }), kind).toEqual([]);
    expect(serverLists.parseServerList([{ id: "bare" }])).toEqual([{ id: "bare" }]);
    for (const id of ["", "a b", "`x`", "@everyone", "a\nb", 7]) expect(read({ id }), String(id)).toEqual([]);
    for (const answer of [null, "x", {}, { data: 1 }]) expect(serverLists.parseServerList(answer)).toEqual([]);
  });
});

describe("a listed model", () => {
  beforeEach(() => refreshServerLists());

  it("is one of the server's text models, with the limits from the list", () => {
    expect(local.listListedServers().map(({ name }) => name)).toEqual(["host/org/Pro-5.3", "host/Lab/Tiny-2B"]);
    expect(local.getModelServer("host/org/Pro-5.3")).toEqual({
      name: "host/org/Pro-5.3", model: "org/Pro-5.3", baseUrl: host.baseUrl, apiKey: "host-secret-1", protocol: "anthropic",
      contextTokens: 1_000_000, maxOutputTokens: 131_072, lean: false, emoji: "🛰️", description: "hosted",
    });
    // Room for the reply has to stay: the server's own 60,000 would fill most of this one.
    expect(local.getModelServer("host/Lab/Tiny-2B")).toMatchObject({ contextTokens: 100_000, maxOutputTokens: 25_000, lean: true });
  });

  it("is named in any case, or by the last part of its id", () => {
    const named = (token: string) => resolveThreadModelChoice(token, ["claude-opus-5-5"]);
    for (const token of ["host/org/Pro-5.3", "HOST/ORG/pro-5.3", "host/pro-5.3"]) expect(named(token), token).toEqual({ kind: "server", name: "host/org/Pro-5.3" });
    expect(parseServerPrefix("[host/tiny-2b] hello")).toEqual({ server: "host/Lab/Tiny-2B", rest: "hello" });
    expect(named("host")).toEqual({ kind: "server", name: "host" });
  });

  it("can be named in a prefix whatever its id looks like, so the message never goes to the main model", async () => {
    const ids = ["org/a+b@v1.0:free", `deep/${"x".repeat(95)}`];
    lists = { [LIST]: { data: [...ids, `${"x".repeat(101)}`].map((id) => ({ id, owned_by: "Host" })) } };
    await refreshServerLists({ force: true });
    expect(local.listListedServers().map(({ model }) => model)).toEqual(ids);
    for (const id of ids) expect(parseServerPrefix(`[host/${id}] secret`), id).toEqual({ server: `host/${id}`, rest: "secret" });
  });

  it("is refused when the list does not have it, and never goes to the main model", () => {
    for (const id of ["org/Gone", "lab/Voice-1", "other/gpt-x", ""]) {
      expect(resolveThreadModelChoice(`host/${id}`, [`host/${id}`]), id).toMatchObject({ kind: "server" });
      expect(local.serverProblem(`host/${id}`), id).toBe(`Model server \`host\` does not list a model \`${id}\`.`);
    }
    vi.stubEnv("HOST_KEY", "");
    expect(local.serverProblem("host/org/Pro-5.3")).toContain("needs `HOST_KEY` in .env");
    expect(local.listListedServers()).toEqual([]);
  });

  it("gives way to one of that name in the config", () => {
    useServers({ host: { ...host, models: { "pro-5.3": { model: "org/Pro-5.3", contextTokens: 200_000 } } } });
    expect(resolveThreadModelChoice("host/pro-5.3", [])).toEqual({ kind: "server", name: "host/pro-5.3" });
    expect(local.getModelServer("host/pro-5.3")).toMatchObject({ contextTokens: 200_000, maxOutputTokens: 60_000 });
    // Its id means the same one, or a thread would move to a second conversation with other limits.
    for (const id of ["org/Pro-5.3", "ORG/pro-5.3"]) expect(resolveThreadModelChoice(`host/${id}`, []), id).toEqual({ kind: "server", name: "host/pro-5.3" });
    for (const id of ["org/Flash-5.3", "flash-5.3"]) expect(resolveThreadModelChoice(`host/${id}`, []), id).toEqual({ kind: "server", name: "host" });
    // It is in the list of choices once.
    expect(local.listListedServers().map(({ name }) => name)).toEqual(["host/Lab/Tiny-2B"]);
  });

  it("is known after a restart, before anybody has asked, also when the server cannot be asked", async () => {
    lists = { [LIST]: new Error("down") };
    forget();
    expect(local.getModelServer("host/Lab/Tiny-2B").contextTokens).toBe(100_000);
    await refreshServerLists({ force: true });
    expect(local.getModelServer("host/Lab/Tiny-2B").contextTokens).toBe(100_000);
    expect(statSync(FILE).mode & 0o777).toBe(0o600);
    expect(readFileSync(FILE, "utf8")).not.toMatch(/host-secret-1|api\.example\.com/);
  });

  it("goes with its server: another address is another list, and a server that is gone leaves nothing", async () => {
    const elsewhere = "https://elsewhere.example.com/models";
    lists[elsewhere] = { data: [{ id: "new/One", owned_by: "Host" }] };
    useServers({ host: { ...host, modelList: { url: elsewhere } } });
    expect(local.listListedServers()).toEqual([]);
    await refreshServerLists();
    expect(local.listListedServers().map(({ name }) => name)).toEqual(["host/new/One"]);
    expect(readFileSync(FILE, "utf8")).not.toContain("Pro-5.3");
  });

  it("does not need the file", () => {
    for (const text of ["{ broken", "[]", '{"x":[{"id":7}]}']) {
      writeFileSync(FILE, text);
      forget();
      expect(local.listListedServers(), text).toEqual([]);
      // Nobody has said yet that it is not there.
      expect(local.getModelServer("host/org/Pro-5.3")).toMatchObject({ model: "org/Pro-5.3", contextTokens: 900_000, maxOutputTokens: 60_000 });
    }
  });
});

let n = 0;
/** A channel or thread, with everything it was shown. */
function place(settings: Record<string, unknown> = {}) {
  const id = `lists-${++n}`;
  setChannelConfig(id, { settings });
  const said: string[] = [];
  const target = {
    id, parentId: null as string | null, guildId: "lists-guild", name: "t", sendTyping: async () => {},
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
  const say = async (text = "hello") => {
    said.length = 0;
    sdk.submitToSdkSession(target as never, { text, userId: OPERATOR, userName: "someone" });
    await quiet();
    return said.join("\n");
  };
  const type = (name: string) => switchConversation({ channelId: id, parentId: null }, OPERATOR, name);
  return { id, target, said, quiet, say, type, setting: () => getChannelConfig(id)?.settings.localModel };
}

describe("choosing a listed model", () => {
  it("offers them after the servers, and marks the one that is used", async () => {
    await refreshServerLists();
    const { id } = place({ localModel: "host/org/Pro-5.3" });
    const names = choicesHere("", id).map(({ name }) => name);
    expect(names).toContain("org/Flash-5.3 · host (hosted)");
    expect(names).toContain("● org/Pro-5.3 · host");
    expect(names).toContain("Lab/Tiny-2B · host");
    expect(choicesHere("tiny", id)).toEqual([{ name: "Lab/Tiny-2B · host", value: "host/Lab/Tiny-2B" }]);
    expect(choicesForThread("PRO-5").map(({ value }) => value)).toContain("host/org/Pro-5.3");
    expect(choicesForJob("").some(({ value }) => value.startsWith("host"))).toBe(false);
  });

  it("does not let a long list push out the other agents' models", async () => {
    lists = { [LIST]: { data: Array.from({ length: 300 }, (_, i) => ({ id: `org/M-${i}`, owned_by: "Host" })) } };
    await refreshServerLists();
    const choices = choicesForThread("");
    expect(choices).toHaveLength(25);
    expect(choices.filter(({ name }) => name.includes("Claude")).length).toBeGreaterThanOrEqual(3);
    expect(choicesForThread("m-299").map(({ value }) => value)).toEqual(["host/org/M-299"]);
  });

  it("does not wait for the server in autocomplete, and has the list for the next key", async () => {
    expect(choicesForThread("pro-5.3")).toEqual([]);
    await vi.waitFor(() => expect(choicesForThread("pro-5.3").map(({ value }) => value)).toEqual(["host/org/Pro-5.3"]));
    expect(asked).toHaveLength(1);
  });

  it("takes a typed line of the list for the model it names", async () => {
    await refreshServerLists();
    const { type, setting } = place();
    await type("● org/Pro-5.3 · host");
    expect(setting()).toBe("host/org/Pro-5.3");
    await type("org/Flash-5.3 · host (hosted)");
    expect(setting()).toBe("host");
    expect(await type("org/Gone · host")).toContain("does not list a model `org/Gone`");
    expect(setting()).toBe("host");
  });

  it("asks the server before it refuses one that it may have since", async () => {
    await refreshServerLists();
    const { type, setting } = place();
    lists = { [LIST]: { data: [...LISTED, { id: "org/New-1", owned_by: "Host", context_length: 300_000 }] } };
    expect(await type("host/new-1")).toContain("org/New-1 · host");
    expect(setting()).toBe("host/org/New-1");
    expect(await type("host/still-missing")).toContain("does not list a model `still-missing`");
    expect(setting()).toBe("host/org/New-1");
  });

  it("takes a name that no list could confirm, because it was tried out", async () => {
    lists = { [LIST]: new Error("down") };
    const { type, setting } = place();
    expect(await type("host/org/Pro-5.3")).toContain("answers here");
    expect(setting()).toBe("host/org/Pro-5.3");
  });

  it("runs the session on it, at the server's address with its key", async () => {
    await refreshServerLists();
    const { say, type } = place();
    await type("host/org/Pro-5.3");
    const said = await say();
    expect(said).toContain("🛰️ running on host, `org/Pro-5.3` (api.example.com) — full tools");
    expect(said).toContain("host, cost not tracked");
    expect(started[0]).toMatchObject({
      ANTHROPIC_BASE_URL: host.baseUrl, ANTHROPIC_AUTH_TOKEN: "host-secret-1", ANTHROPIC_MODEL: "org/Pro-5.3",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "131072",
    });
  });

  it("says so in the thread when the server no longer has it, and starts nothing", async () => {
    await refreshServerLists();
    const { say } = place({ localModel: "host/org/Gone" });
    expect(await say()).toContain("does not list a model `org/Gone`");
    expect(started).toEqual([]);

    lists = { [LIST]: { data: [...LISTED, { id: "org/Gone", owned_by: "Host" }] } };
    expect(await say()).toContain("running on host, `org/Gone`");
    expect(started).toHaveLength(1);
  });

  it("starts a thread on one that is newer than the list, from a prefix and from /thread", async () => {
    await refreshServerLists();
    lists = { [LIST]: { data: [...LISTED, { id: "org/New-1", owned_by: "Host" }] } };
    const thread = place();
    const channel = { ...place().target, type: ChannelType.GuildText, isDMBased: () => false };
    await handleMessage({
      id: "m-prefix", type: MessageType.Default, system: false, content: "[host/new-1] hello", embeds: [], guildId: "lists-guild",
      channelId: channel.id, channel, author: { id: OPERATOR, bot: false, tag: "op", username: "op", displayName: "op" },
      flags: { has: () => false }, attachments: new Collection(), mentions: { has: () => true },
      react: async () => {}, reply: async () => {}, startThread: async ({ name }: { name: string }) => Object.assign(thread.target, { name }),
    } as never);
    expect(thread.setting()).toBe("host/org/New-1");

    await thread.quiet();
    lists = { [LIST]: { data: [{ id: "org/New-2", owned_by: "Host" }] } };
    const second = place();
    const send = vi.fn(async () => ({ id: "starter", startThread: async ({ name }: { name: string }) => Object.assign(second.target, { name }) }));
    const slash = async (model: string) => {
      const replies: string[] = [];
      const reply = async (said: string | { content: string }) => void replies.push(typeof said === "string" ? said : said.content);
      const interaction = {
        commandName: "thread", user: { id: OPERATOR, tag: "op", username: "op", displayName: "op" }, member: null, guildId: "lists-guild", deferred: false,
        channelId: `${second.id}-channel`, channel: { id: `${second.id}-channel`, name: "general", type: ChannelType.GuildText, isThread: () => false, send },
        inGuild: () => true, isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => true,
        options: { getString: (name: string) => ({ prompt: "hello", model })[name] ?? null, getAttachment: () => null },
        reply, editReply: reply, deferReply: async () => void (interaction.deferred = true),
      };
      await handleInteraction(interaction as never);
      return replies.join("\n");
    };
    expect(await slash("host/nowhere")).toContain("does not list a model `nowhere`");
    expect(send).not.toHaveBeenCalled();
    lists = { [LIST]: { data: [{ id: "org/New-3", owned_by: "Host" }] } };
    expect(await slash("host/new-3")).toContain("org/New-3 · host");
    expect(second.setting()).toBe("host/org/New-3");
    await second.quiet();
  });
});

it("leaves no file behind for a bot without such a server", async () => {
  useServers({});
  await refreshServerLists();
  expect(existsSync(FILE)).toBe(false);
});
