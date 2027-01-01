// Places that share what they know with each other only (`contexts` in the config): what an
// agent there is told, and what its tools give it. Asked through the MCP server that a
// session is given, against a stand-in Discord.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dataDir = process.env.DISCORDCLAW_DATA_DIR!;
const configFile = path.join(dataDir, "contexts-config.json");
vi.stubEnv("DISCORDCLAW_CONFIG", configFile);

const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { findContext } = await import("../../src/shared/contexts.js");
const { addMessage, createSession, deleteSession, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { recordFileEdit } = await import("../../src/db/file-edits.js");
const { setDiscordClient } = await import("../../src/agent/tools.js");
const { createBridgeMcpServer } = await import("../../src/sdk/bridge.js");
const { contextOf, settingsKeptWith } = await import("../../src/sdk/context.js");
const { dropConversations, lose } = await import("../../src/sdk/conversations.js");
const { claudeOptions } = await import("../../src/providers/claude/session.js");
const { getChannelConfig } = await import("../../src/db/index.js");
const { setUpAgent } = await import("../../src/sdk/agent-setup.js");
const { getProvider } = await import("../../src/providers/registry.js");
const { unwantedNotes } = await import("../../src/providers/claude/notes.js");
const { whyNotTo } = await import("../../src/bot/fork.js");
const { indexAllFiles } = await import("../../src/memory/memory.js");

const SERVER = "100000000000000009";
const THEIRS = "100000000000000008"; // the server of a customer
const THEIR_CHANNEL = "100000000000000080";
const SHARED = "100000000000000010"; // a channel that both customers have threads in
const OWN = "100000000000000020"; // a channel of the blue one alone
const NEW = "100000000000000030"; // each thread in here is on its own
const [RED_1, RED_2, BLUE_1, BLUE_2, MINE, NEW_1, NEW_2, RED_IN_OWN] = [11, 12, 13, 21, 14, 31, 32, 22].map((n) => `1000000000000000${n}`);
const PARENTS: Record<string, string> = { [RED_1]: SHARED, [RED_2]: SHARED, [BLUE_1]: SHARED, [BLUE_2]: OWN, [MINE]: SHARED, [NEW_1]: NEW, [NEW_2]: NEW, [RED_IN_OWN]: OWN };
const at = (...ids: string[]) => ids.map((id) => `discord:${id}`);

const CONTEXTS = { red: { places: at(RED_1, RED_2, RED_IN_OWN) }, blue: { places: at(BLUE_1, OWN) }, fresh: { places: at(NEW), threadsApart: true }, outside: { places: at(THEIRS) } };

const place = (channelId: string) => ({ channelId, parentId: PARENTS[channelId], guildId: SERVER });
const session = (channelId: string) => ({ ...place(channelId), context: contextOf(place(channelId)) });

async function ask(channelId: string, tool: string, args: object = {}): Promise<any> {
  const server = createBridgeMcpServer(session(channelId) as never);
  const text = (await (server.instance as any)._registeredTools[tool].handler(args, {})).content[0].text as string;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
const titles = (answer: any): string[] => answer.threads.map((one: { id: string }) => one.id).sort();
const seat = (channelId: string) => ({ ...place(channelId), target: { guildId: SERVER, isThread: () => true }, provider: getProvider("claude")!, model: "claude-opus-5-5" });

/** Discord as far as the tools ask it. */
const discord = {
  channels: {
    fetch: async (id: string) => ({ id, guildId: SERVER, parentId: PARENTS[id] ?? null, type: PARENTS[id] ? 11 : 0, name: id, isThread: () => id in PARENTS, messages: { fetch: async () => new Map() } }),
  },
} as never;

beforeAll(async () => {
  writeFileSync(configFile, JSON.stringify({ contexts: CONTEXTS }));
  resetAppConfigCache();
  initDb();
  for (const [id, parentId] of Object.entries(PARENTS)) {
    setChannelConfig(id, { guildId: SERVER, parentId });
    createSession({ id: `ctx:${id}`, discordKey: `thread:${id}`, guildId: SERVER, channelId: parentId, userId: "u" });
    addMessage({ sessionId: `ctx:${id}`, role: "user", content: `the invoice of ${id}` });
    recordFileEdit({ channelId: id, parentId, guildId: SERVER, paths: ["/srv/prices.md"] });
  }
  deleteSession(`ctx:${BLUE_2}`); // archived
  setDiscordClient(discord);
  const memory = path.join(dataDir, "memory");
  for (const folder of ["", "contexts/red", "contexts/blue"]) mkdirSync(path.join(memory, folder), { recursive: true });
  writeFileSync(path.join(memory, "everybody.md"), "The invoice address of the operator");
  writeFileSync(path.join(memory, "contexts/red/red.md"), "The invoice of red has a discount");
  writeFileSync(path.join(memory, "contexts/blue/blue.md"), "The invoice of blue is late");
  await indexAllFiles();
});
afterAll(() => {
  setDiscordClient(null);
  vi.unstubAllEnvs();
  resetAppConfigCache();
});

const OPENED = "100000000000000041";
it("goes by a context that comes while the agent runs: its threads stay in it, and the memory for everybody is closed", async () => {
  mkdirSync(path.join(dataDir, "skills", "mem9"), { recursive: true });
  writeFileSync(path.join(dataDir, "skills", "mem9", "auth.json"), JSON.stringify({ api_key: "none" }));
  let context: ReturnType<typeof contextOf>;
  const server = createBridgeMcpServer({ ...place(RED_1), get context() { return context; } } as never);
  const tools = (server.instance as any)._registeredTools;
  const threads = { create: async () => ({ id: OPENED, guildId: SERVER, parentId: SHARED, name: "n", isThread: () => true, send: async () => ({ id: "1" }) }) };
  const open = async () => {
    setDiscordClient({ channels: { fetch: async (id: string) => (id === OPENED ? threads.create() : { id, guildId: SERVER, type: 0, isThread: () => false, threads }) } } as never);
    await tools.create_thread.handler({ channel_id: SHARED, name: "n" }, {});
    setDiscordClient(discord);
    return contextOf({ channelId: OPENED, parentId: SHARED })?.name;
  };
  expect(await open()).toBeUndefined();
  rmSync(path.join(dataDir, "skills", "mem9"), { recursive: true });
  context = contextOf(place(RED_1));
  expect((await tools.mem9_store.handler({ content: "x" }, {})).content[0].text).toContain("a memory of its own");
  expect((await tools.memory_search.handler({ query: "invoice" }, {})).content[0].text).not.toContain("everybody");
  expect(await open()).toBe("red");
});

describe("which context a place is in", () => {
  const contexts = parseAppConfig({ contexts: CONTEXTS }).contexts;
  const name = (channelId: string, parentId?: string, guildId?: string) => findContext({ contexts }, { channelId, parentId, guildId })?.name;

  it("takes the thread's own before that of its channel", () => {
    expect(name(RED_1, SHARED)).toBe("red");
    expect(name(BLUE_2, OWN)).toBe("blue");
    expect(name(RED_IN_OWN, OWN)).toBe("red");
    expect(name(MINE, SHARED)).toBeUndefined();
  });

  it("gives each thread its own where they are apart", () => {
    expect(name(NEW_1, NEW)).toBe(`fresh.${NEW_1}`);
    expect(name(NEW_2, NEW)).not.toBe(name(NEW_1, NEW));
  });

  it("refuses a place in two of them, and a name that is no folder", () => {
    expect(() => parseAppConfig({ contexts: { a: { places: at(RED_1) }, b: { places: at(RED_1) } } })).toThrow(/is in the context \\"a\\" as well/);
    expect(() => parseAppConfig({ contexts: { "../a": { places: [] } } })).toThrow(/lowercase/);
  });

  it("takes a whole server, but for places that have their own", () => {
    expect(name(THEIR_CHANNEL, undefined, THEIRS)).toBe("outside");
    expect(name("100000000000000081", THEIR_CHANNEL, THEIRS)).toBe("outside");
    expect(name(RED_1, THEIR_CHANNEL, THEIRS)).toBe("red");
    expect(name(MINE, SHARED, SERVER)).toBeUndefined();
  });

  it("keeps a fork with its original, also when the conversation there is lost or dropped", () => {
    const fork = "100000000000000015";
    const settings = { ...settingsKeptWith(place(RED_1)), sdkSessionId: "a", provider: "claude", server: false };
    for (const now of [settings, lose(settings, false), dropConversations(settings)]) {
      setChannelConfig(fork, { parentId: SHARED, settings: now });
      expect(contextOf({ channelId: fork, parentId: SHARED })?.name).toBe("red");
      expect(contextOf({ channelId: fork, parentId: OWN })?.name).toBe("red");
    }
    expect(settingsKeptWith(place(MINE))).toEqual({});
  });

  it("starts nobody when a context lists a category, which would not count", () => {
    const category = "100000000000000007";
    writeFileSync(configFile, JSON.stringify({ contexts: { red: { places: at(category) } } }));
    resetAppConfigCache();
    const below = seat(RED_1);
    try {
      expect(() => setUpAgent({ ...below, target: { ...below.target, parent: { parentId: category } } }, { getUserId: () => "u" })).toThrow(/has a category/);
    } finally {
      writeFileSync(configFile, JSON.stringify({ contexts: CONTEXTS }));
      resetAppConfigCache();
    }
  });
});

describe("what the tools give an agent in a context", () => {
  it("finds the threads of its context, in whatever channels", async () => {
    for (const [tool, args] of [["list_threads", {}], ["search_threads", { query: "invoice" }], ["list_threads", { scope: "server" }], ["search_threads", { query: "invoice", scope: "server" }]] as const) {
      expect(titles(await ask(RED_1, tool, args)), tool).toEqual([RED_2, RED_IN_OWN].sort());
      expect(titles(await ask(BLUE_1, tool, args)), tool).toEqual([BLUE_2]);
      expect(titles(await ask(NEW_1, tool, args)), tool).toEqual([]);
    }
    expect(titles(await ask(RED_1, "who_edited", { file: "/srv/prices.md" }))).toEqual([RED_1, RED_2, RED_IN_OWN].sort());
  });

  it("reads the history of its context only", async () => {
    const said = async (id: string) => (await ask(id, "get_conversation_history")).messages.map((one: { content: string }) => one.content.split(" ").at(-1)).sort();
    expect(await said(RED_1)).toEqual([RED_1, RED_2, RED_IN_OWN].sort());
    expect(await said(BLUE_2)).toEqual([BLUE_1, BLUE_2].sort());
    expect(await said(NEW_1)).toEqual([NEW_1]);
    expect((await ask(RED_1, "get_conversation_stats")).totalMessages).toBe(3);
    expect((await ask(RED_1, "get_conversation_history", { scope: "all" })).error).toMatch(/shares its context/);
  });

  it("opens no thread of another one, also when it has the id", async () => {
    expect(await ask(RED_1, "get_channel_history", { channel_id: RED_2 })).not.toHaveProperty("error");
    for (const other of [BLUE_1, BLUE_2, MINE, SHARED, NEW_1]) expect((await ask(RED_1, "get_channel_history", { channel_id: other })).error, other).toMatch(/not one of/);
    expect(await ask(NEW_1, "get_channel_history", {})).not.toHaveProperty("error");
  });

  it("has its own memory, searchable as soon as it is written", async () => {
    const found = async (id: string) => ((await ask(id, "memory_search", { query: "invoice" })).local ?? []).map((one: { path: string }) => path.basename(one.path)).sort();
    expect(await found(RED_1)).toEqual(["red.md"]);
    expect(await found(BLUE_1)).toEqual(["blue.md"]);
    expect(await found(NEW_1)).toEqual([]);
    writeFileSync(path.join(dataDir, "memory/contexts/red/later.md"), "One more invoice");
    expect(await found(RED_2)).toEqual(["later.md", "red.md"]);
  });

  it("reads no memory file of others", async () => {
    expect(await ask(RED_1, "memory_get", { path: "memory/contexts/red/red.md" })).toContain("discount");
    for (const file of ["memory/everybody.md", "memory/contexts/blue/blue.md", "memory/contexts/red/../blue/blue.md", "discordclaw.db", "memory/contexts/redder/a.md"]) {
      expect(await ask(RED_1, "memory_get", { path: file }), file).toMatch(/not in the memory of this context/);
    }
  });

  it("keeps a thread that its agent opens, but none that was there or is on another server", async () => {
    const opened = async (id: string, guildId: string) => {
      const thread = { id, guildId, parentId: SHARED, name: "n", isThread: () => true, send: async () => ({ id: "1" }) };
      const channels = { fetch: async (one: string) => (one === id ? thread : { id: one, guildId, type: 0, isThread: () => false, threads: { create: async () => thread } }) };
      setDiscordClient({ channels } as never);
      expect(await ask(RED_1, "create_thread", { channel_id: SHARED, name: "n" })).toMatchObject({ success: true });
      return contextOf({ channelId: id, parentId: SHARED })?.name;
    };
    setChannelConfig("100000000000000018", { parentId: SHARED });
    try {
      expect(await opened("100000000000000016", SERVER)).toBe("red");
      expect(getChannelConfig("100000000000000016")).toMatchObject({ parentId: SHARED, guildId: SERVER });
      expect(await opened("100000000000000017", THEIRS)).toBeUndefined();
      expect(await opened("100000000000000018", SERVER)).toBeUndefined();
    } finally {
      setDiscordClient(discord);
    }
  });

  it("changes nothing for everybody else", async () => {
    expect(titles(await ask(MINE, "list_threads"))).toEqual([RED_1, RED_2, BLUE_1].sort());
    expect((await ask(MINE, "memory_search", { query: "invoice", max_results: 10 })).local.map((one: { path: string }) => path.basename(one.path))).toEqual(expect.arrayContaining(["everybody.md", "red.md", "blue.md"]));
    expect(await ask(MINE, "memory_get", { path: "memory/everybody.md" })).toContain("operator");
  });
});

describe("what an agent in a context is told", () => {
  const setup = (id: string) => setUpAgent(seat(id), { getUserId: () => "u" }).options;

  it("gets no notes that others share, but those of a channel that is all its own", () => {
    const workspace = setup(RED_1).workspace;
    const folder = (id: string) => path.join(workspace, "sessions", id);
    expect(setup(RED_1).foreignNotes).toEqual([workspace, folder(SHARED)]);
    expect(setup(BLUE_2).foreignNotes).toEqual([workspace]);
    expect(setup(NEW_1).foreignNotes).toEqual([workspace, folder(NEW)]);
    expect(setup(MINE)).not.toHaveProperty("foreignNotes");
    expect(unwantedNotes(setup(RED_1))).toHaveLength(5);
  });

  it("lets the programs it runs know", () => {
    expect(setup(RED_1).env).toEqual({ TH_CONTEXT: "red", TH_PLACE: `discord:${RED_1}` });
    expect(claudeOptions({ ...setup(RED_1), messages: [] as never, abort: new AbortController() }).env).toMatchObject({ TH_CONTEXT: "red" });
    expect(setup(MINE).env).toEqual({ TH_PLACE: `discord:${MINE}` });
  });

  it("is told where its memory is and that others are none of its business", () => {
    const { instructions } = setup(RED_1);
    expect(instructions).toContain(path.join(dataDir, "memory/contexts/red/"));
    expect(instructions).toMatch(/## Kept apart/);
    expect(instructions).toContain("not in a cloud memory"); // a soul can say to search one
    expect(instructions).not.toContain(`write it as Markdown in ${path.join(dataDir, "memory")}/ `);
    expect(setup(MINE).instructions).not.toMatch(/Kept apart|contexts/);
  });
});

it("lets no conversation be copied into another context", () => {
  const everything = { has: () => true };
  const to = (id: string) => ({ id, type: 0, guildId: SERVER, permissionsFor: () => everything });
  const why = (source: string, target: string) => whyNotTo(to(target) as never, { source: { id: source, parentId: PARENTS[source], guildId: SERVER, type: 11 } as never, person: {} as never, me: {} as never });
  expect(why(RED_1, OWN)).toMatch(/kept apart/);
  expect(why(MINE, OWN)).toMatch(/kept apart/);
  expect(why(BLUE_1, OWN)).toBeUndefined();
  expect(why(RED_1, SHARED)).toBeUndefined();
  expect(why(NEW_1, NEW)).toBeUndefined();
});
