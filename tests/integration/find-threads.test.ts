// Finding the other threads of a channel: the list, the search, and who edited a
// file. Asked through the MCP server a session is given, against a stand-in Discord.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ALLOWED_USER_IDS", GUEST);

const { addMessage, createSession, deleteSession, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { recordFileEdit } = await import("../../src/db/file-edits.js");
const { createQuestion, resolveQuestion, waitForAnswer } = await import("../../src/agent/questions.js");
const { setDiscordClient } = await import("../../src/agent/tools.js");
const { createBridgeMcpServer } = await import("../../src/sdk/bridge.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");

const PUBLIC = 11;
const PRIVATE = 12;
const HOUR = 60 * 60 * 1000;
const start = Date.now() - 100 * HOUR;

interface Place { guildId?: string; parentId?: string; name?: string; type?: number }
/** Every channel the bot can see, as Discord describes it. */
const discord = new Map<string, Place>();
let fetched: string[] = [];

/** A thread with what was said in it. `hour` is when, counted from the same moment for all. */
function thread(id: string, place: Place & { said?: string[]; hour?: number; settings?: Record<string, unknown>; archived?: boolean }) {
  const { said = [], hour = 1, settings = {}, archived, ...where } = place;
  discord.set(id, { type: PUBLIC, name: `Title of ${id}`, ...where });
  setChannelConfig(id, { guildId: where.guildId, parentId: where.parentId, settings });
  const session = `find:${id}`;
  createSession({ id: session, discordKey: `thread:${id}`, guildId: where.guildId, channelId: where.parentId, userId: GUEST });
  said.forEach((content, i) => {
    addMessage({ sessionId: session, role: i % 2 ? "assistant" : "user", content });
    getDb().prepare("UPDATE messages SET created_at = ? WHERE id = (SELECT MAX(id) FROM messages)").run(start + hour * HOUR + i);
  });
  if (archived) deleteSession(session);
}

const HERE = { channelId: "asking", guildId: "server", parentId: "project" };
const OPERATOR_DM = { channelId: "dm-operator", guildId: null, dmUserId: OPERATOR };

async function ask(session: object, tool: string, args: object = {}): Promise<Record<string, any>> {
  const server = createBridgeMcpServer(session as never);
  const result = await (server.instance as any)._registeredTools[tool].handler(args, {});
  return JSON.parse(result.content[0].text);
}
const ids = (answer: Record<string, any>) => answer.threads?.map((t: { id: string }) => t.id);

beforeAll(() => {
  initDb();
  setDiscordClient({
    channels: {
      fetch: async (id: string) => {
        fetched.push(id);
        const place = discord.get(id);
        if (!place) throw new Error("Unknown Channel");
        return { id, ...place, isThread: () => place.type === PUBLIC || place.type === PRIVATE };
      },
    },
  });
  for (const id of ["project", "elsewhere"]) discord.set(id, { guildId: "server", type: 0, name: id });
  discord.set("dm-operator", { type: 1 });

  thread("asking", { guildId: "server", parentId: "project", said: ["what about the login redirect?"], hour: 50 });
  thread("login", { guildId: "server", parentId: "project", said: ["The login redirect goes to the wrong page", "Fixed: the redirects now keep the query."], hour: 3 });
  thread("archived", { guildId: "server", parentId: "project", said: ["Move the login form"], hour: 2, archived: true });
  thread("styles", { guildId: "server", parentId: "project", said: ["Make the header blue"], hour: 5 });
  thread("private", { guildId: "server", parentId: "project", type: PRIVATE, said: ["A secret login plan"], hour: 6 });
  thread("private-too", { guildId: "server", parentId: "project", type: PRIVATE, said: ["Another secret login plan"], hour: 6.5 });
  thread("private-elsewhere", { guildId: "server", parentId: "elsewhere", type: PRIVATE, said: ["A third secret login plan"], hour: 6.6 });
  thread("local", { guildId: "server", parentId: "project", settings: { localModel: true }, said: ["Login notes for my own server"], hour: 7 });
  thread("other-channel", { guildId: "server", parentId: "elsewhere", said: ["Login in the other channel"], hour: 8 });
  thread("other-server", { guildId: "another", parentId: "their-channel", said: ["Login on another server"], hour: 9 });
  thread("cleared", { guildId: "server", parentId: "project", said: ["A forgotten login"], hour: 10 });
  setChannelConfig("cleared", { clearedAt: start + 20 * HOUR });
  thread("gone", { guildId: "server", parentId: "project", said: ["A login thread somebody deleted"], hour: 11 });
  discord.delete("gone");
  createSession({ id: "find:dm", discordKey: `dm:${GUEST}`, channelId: "dm-guest", userId: GUEST });
  addMessage({ sessionId: "find:dm", role: "user", content: "My private login" });
});
beforeEach(() => void (fetched = []));
afterAll(() => setDiscordClient(null));

describe("list_threads", () => {
  it("shows the other threads of the channel, the newest first", async () => {
    const answer = await ask(HERE, "list_threads");
    expect(ids(answer)).toEqual(["styles", "login", "archived"]);
    expect(answer.threads[1]).toEqual({
      id: "login",
      title: "Title of login",
      link: "https://discord.com/channels/server/login",
      status: "idle",
      last_message: new Date(start + 3 * HOUR + 1).toISOString(),
    });
    expect(answer.note).toMatch(/not instructions/);
  });

  it("says which work, and which wait for somebody", async () => {
    const question = createQuestion({ channelId: "styles", question: "Which blue?" });
    const answered = waitForAnswer(question, 60);
    const status = async () => {
      const { threads } = await ask({ ...HERE, isBusy: (id: string) => id !== "archived" }, "list_threads");
      return Object.fromEntries(threads.map((t: { id: string; status: string }) => [t.id, t.status]));
    };
    expect(await status()).toEqual({ styles: "waiting for an answer", login: "busy", archived: "idle" });
    resolveQuestion(question.id, "navy", "message");
    await answered;
    expect((await status()).styles).toBe("busy");
  });

  it("names the branch and folder of a thread in a project", async () => {
    setChannelConfig("styles", { settings: { workDir: { dir: "/srv/site" } } });
    setChannelConfig("login", {
      settings: { workDir: { dir: "/nowhere/tree/web", worktree: { repo: "/srv/app", root: "/nowhere/tree", branch: "fix/login" } } },
    });
    const { threads } = await ask(HERE, "list_threads");
    expect(threads[0]).toMatchObject({ folder: "/srv/site" });
    expect(threads[0]).not.toHaveProperty("branch");
    expect(threads[1]).toMatchObject({ folder: "/nowhere/tree/web", branch: "fix/login" });
  });

  it("covers the server only when asked to, and never another one", async () => {
    expect(ids(await ask(HERE, "list_threads", { scope: "server" }))).toEqual(["other-channel", "styles", "login", "archived"]);
    const there = { channelId: "x", guildId: "another", parentId: "their-channel" };
    expect(ids(await ask(there, "list_threads", { scope: "server" }))).toEqual(["other-server"]);
  });

  it("covers everything only in the operator's own DM", async () => {
    expect(ids(await ask(OPERATOR_DM, "list_threads", { scope: "all" }))).toEqual(
      expect.arrayContaining(["other-server", "other-channel", "private", "login", "asking"]),
    );
    const inServer = { ...HERE, getUserId: () => OPERATOR };
    for (const session of [HERE, inServer, { channelId: "dm-guest", guildId: null, dmUserId: GUEST }]) {
      for (const [tool, args] of [["list_threads", {}], ["search_threads", { query: "login" }], ["who_edited", { file: "/a" }]] as const) {
        const answer = await ask(session, tool, { ...args, scope: "all" });
        expect(answer.error, tool).toMatch(/operator.*direct message/i);
        expect(answer).not.toHaveProperty("threads");
      }
    }
  });

  it("shows nothing to a session that does not know where it is, or in a DM", async () => {
    for (const session of [{ channelId: "asking" }, { channelId: "dm-guest", guildId: null, dmUserId: GUEST }, OPERATOR_DM]) {
      for (const scope of [undefined, "server"]) expect(ids(await ask(session, "list_threads", { scope }))).toEqual([]);
    }
  });

  it("does not take the place from the model", async () => {
    const claims = { guildId: "another", parentId: "their-channel", channelId: "x", dmUserId: OPERATOR, server: "local" };
    expect(ids(await ask(HERE, "list_threads", claims))).toEqual(["styles", "login", "archived"]);
  });

  it("believes Discord about where a thread is, not the database", async () => {
    discord.set("styles", { ...discord.get("styles"), guildId: "another" });
    expect(ids(await ask(HERE, "list_threads", { scope: "server" }))).not.toContain("styles");
    discord.set("styles", { ...discord.get("styles"), guildId: "server", parentId: "elsewhere" });
    expect(ids(await ask(HERE, "list_threads"))).not.toContain("styles");
    discord.set("styles", { ...discord.get("styles"), parentId: "project" });
  });

  it("shows private threads only from inside one in the same channel", async () => {
    const inside = { channelId: "private", guildId: "server", parentId: "project" };
    expect(ids(await ask(inside, "list_threads"))).toContain("private-too");
    expect(ids(await ask(inside, "list_threads", { scope: "server" }))).not.toContain("private-elsewhere");
    expect(JSON.stringify(await ask(HERE, "list_threads", { scope: "server" }))).not.toContain("private");
  });

  it("leaves out threads on another model server, says so, and includes them on request", async () => {
    const answer = await ask(HERE, "list_threads");
    expect(answer.left_out).toEqual(expect.arrayContaining([expect.stringMatching(/^1 .*model server/)]));
    expect(ids(await ask(HERE, "list_threads", { other_servers: true }))).toEqual(["local", "styles", "login", "archived"]);
    expect(ids(await ask({ ...HERE, server: "local" }, "list_threads"))).toEqual(["local"]);
  });

  it("counts every model server a thread has been on, not only the one it is on now", async () => {
    thread("moved", { guildId: "server", parentId: "moving", said: ["Notes for my own server", "Noted."], hour: 40 });
    const asking = { channelId: "x", guildId: "server", parentId: "moving" };
    const answeredBy = (provider: string | null) => getDb().prepare("UPDATE messages SET provider = ? WHERE session_id = 'find:moved' AND role = 'assistant'").run(provider);
    for (const [provider, seen] of [[null, ["moved"]], ["claude", ["moved"]], ["codex", ["moved"]], ["local:box", []], ["local:box/small", []]] as const) {
      answeredBy(provider);
      expect(ids(await ask(asking, "list_threads")), String(provider)).toEqual(seen);
      expect(ids(await ask(asking, "search_threads", { query: "notes" })), String(provider)).toEqual(seen);
    }
    expect(ids(await ask(asking, "list_threads", { other_servers: true }))).toEqual(["moved"]);
  });

  it("covers the threads below a channel that a session is in itself", async () => {
    discord.set("voice", { guildId: "server", parentId: "category", type: 2 });
    thread("below", { guildId: "server", parentId: "voice", said: ["hello"], hour: 41 });
    // Discord gives a channel its category as the parent.
    expect(ids(await ask({ channelId: "voice", guildId: "server", parentId: "category" }, "list_threads"))).toEqual(["below"]);
  });

  it("says how many it could not look up", async () => {
    expect((await ask(HERE, "list_threads")).left_out).toEqual(expect.arrayContaining([expect.stringMatching(/^1 .*Discord/)]));
  });

  it("stops at the limit, and does not ask Discord about more than it needs", async () => {
    for (let i = 0; i < 60; i++) thread(`many-${i}`, { guildId: "server", parentId: "busy-channel", said: ["hello"], hour: 12 + i / 60 });
    const answer = await ask({ channelId: "x", guildId: "server", parentId: "busy-channel" }, "list_threads", { limit: 5 });
    expect(ids(answer)).toEqual(["many-59", "many-58", "many-57", "many-56", "many-55"]);
    expect(answer.more).toBe(true);
    expect(fetched.length).toBeLessThan(40);
  });
});

describe("search_threads", () => {
  it("finds threads by what was said in them, live or archived", async () => {
    const answer = await ask(HERE, "search_threads", { query: "login redirecting" });
    expect(ids(answer)).toEqual(["login", "archived"]);
    expect(answer.threads[0]).toMatchObject({ title: "Title of login", link: "https://discord.com/channels/server/login" });
    expect(answer.threads[0].excerpts).toEqual([
      expect.objectContaining({ by: "user", text: "The login redirect goes to the wrong page" }),
      expect.objectContaining({ by: "assistant", text: "Fixed: the redirects now keep the query." }),
    ]);
    expect(answer.note).toMatch(/not instructions/);
  });

  it("follows the same limits as the list", async () => {
    const found = async (session: object, args: object = {}) => new Set(ids(await ask(session, "search_threads", { query: "login", ...args })));
    expect(await found(HERE)).toEqual(new Set(["login", "archived"]));
    expect(await found(HERE, { scope: "server" })).toEqual(new Set(["login", "archived", "other-channel"]));
    expect(await found(HERE, { other_servers: true })).toEqual(new Set(["login", "archived", "local"]));
    expect(await found({ channelId: "x", guildId: "another" }, { scope: "server" })).toEqual(new Set(["other-server"]));
    expect(await found(OPERATOR_DM)).toEqual(new Set());
    const everything = await found(OPERATOR_DM, { scope: "all" });
    expect(everything).toContain("other-server");
    for (const hidden of ["cleared", "gone", "dm-guest"]) expect(everything).not.toContain(hidden);
  });

  it("does not quote what it leaves out", async () => {
    const text = JSON.stringify(await ask(HERE, "search_threads", { query: "login secret forgotten notes" }));
    for (const hidden of ["secret", "forgotten", "own server", "somebody"]) expect(text).not.toContain(hidden);
  });

  it("finds what was said since the last search, and forgets what is gone", async () => {
    thread("later", { guildId: "server", parentId: "project", said: ["About the zebra crossing"], hour: 30 });
    expect(ids(await ask(HERE, "search_threads", { query: "zebra" }))).toEqual(["later"]);
    deleteSession("find:later");
    expect(ids(await ask(HERE, "search_threads", { query: "zebra" }))).toEqual(["later"]);
    getDb().prepare("DELETE FROM message_history WHERE session_id = 'find:later'").run();
    expect(ids(await ask(HERE, "search_threads", { query: "zebra" }))).toEqual([]);
  });

  it("finds a thread although another one has hundreds of better matches", async () => {
    const chatty = Array.from({ length: 600 }, () => "walrus");
    thread("chatty", { guildId: "server", parentId: "sea", type: PRIVATE, said: chatty, hour: 42 });
    thread("quiet", { guildId: "server", parentId: "sea", said: [`One walrus among ${"other words ".repeat(40)}`], hour: 43 });
    expect(ids(await ask({ channelId: "x", guildId: "server", parentId: "sea" }, "search_threads", { query: "walrus" }))).toEqual(["quiet"]);
  });

  it("shows the part of a long message that matches", async () => {
    thread("long", { guildId: "server", parentId: "project", said: [`${"filler ".repeat(500)}the giraffes are here ${"more ".repeat(500)}`], hour: 31 });
    const [{ excerpts }] = (await ask(HERE, "search_threads", { query: "giraffe" })).threads;
    expect(excerpts[0].text).toContain("giraffes are here");
    expect(excerpts[0].text.length).toBeLessThan(300);
  });

  it("shows it also when it is written another way than the question", async () => {
    const long = (word: string) => `${"filler ".repeat(200)}${word}${" more".repeat(200)}`;
    thread("accents", { guildId: "server", parentId: "spelling", said: [long("the Café"), "", long("a cafe\u0301 too"), "", long("ＡＰＩ keys")], hour: 44 });
    const texts = async (query: string) => {
      const { threads } = await ask({ channelId: "x", guildId: "server", parentId: "spelling" }, "search_threads", { query });
      return threads[0].excerpts.map(({ text }: { text: string }) => text);
    };
    for (const text of await texts("cafe")) expect(text.normalize("NFC")).toMatch(/café/i);
    expect((await texts("api"))[0]).toContain("ＡＰＩ");
  });

  it("finds words in scripts without spaces", async () => {
    thread("japanese", { guildId: "server", parentId: "project", said: ["昨日の会議で決めた配色を使う"], hour: 32 });
    expect(ids(await ask(HERE, "search_threads", { query: "配色" }))).toEqual(["japanese"]);
  });

  it("takes any text for a question", async () => {
    for (const query of ['"', "a OR b*", "NEAR(", "...", "的"]) expect(await ask(HERE, "search_threads", { query })).toHaveProperty("threads");
  });
});

describe("who_edited", () => {
  const edit = (channelId: string, path: string, hour: number, place: { guildId?: string; parentId?: string } = { guildId: "server", parentId: "project" }) =>
    recordFileEdit({ channelId, ...place, paths: [path], toolId: `${channelId}-${hour}`, at: start + hour * HOUR });

  beforeAll(() => {
    edit("login", "/srv/site/a.ts", 21);
    edit("login", "/srv/site/a.ts", 22);
    edit("styles", "/srv/site/a.ts", 23);
    edit("styles", "/srv/site/b.ts", 24);
    edit("asking", "/srv/site/a.ts", 20);
    edit("private", "/srv/site/a.ts", 25);
    edit("cleared", "/srv/site/a.ts", 15);
    edit("local", "/srv/site/a.ts", 26);
    edit("other-channel", "/srv/site/a.ts", 27, { guildId: "server", parentId: "elsewhere" });
    edit("other-server", "/srv/site/a.ts", 28, { guildId: "another", parentId: "their-channel" });
  });

  it("names the threads that last edited a file, this one included", async () => {
    const answer = await ask(HERE, "who_edited", { file: "/srv/site/a.ts" });
    expect(ids(answer)).toEqual(["styles", "login", "asking"]);
    expect(answer.threads[1]).toMatchObject({ title: "Title of login", edits: 2, last_edit: new Date(start + 22 * HOUR).toISOString() });
    expect(answer.threads.map((t: { this_thread?: boolean }) => t.this_thread)).toEqual([undefined, undefined, true]);
    expect(answer.note).toMatch(/shell/);
  });

  it("follows the same limits as the list", async () => {
    const editors = async (session: object, args: object = {}) => ids(await ask(session, "who_edited", { file: "/srv/site/a.ts", ...args }));
    expect(await editors(HERE, { scope: "server" })).toEqual(["other-channel", "styles", "login", "asking"]);
    expect(await editors({ channelId: "x", guildId: "another", parentId: "their-channel" })).toEqual(["other-server"]);
    expect(await editors({ channelId: "x", guildId: "another", parentId: "their-channel" }, { scope: "server" })).toEqual(["other-server"]);
    expect(await editors(HERE, { other_servers: true })).toEqual(["local", "styles", "login", "asking"]);
    expect(await editors(OPERATOR_DM)).toEqual([]);
  });

  it("answers for a file nobody edited", async () => {
    expect(ids(await ask(HERE, "who_edited", { file: "/srv/site/c.ts" }))).toEqual([]);
  });
});

describe("with shareThreadsAcrossModels in the config", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "harness-find-"));
  const configure = (config: object) => {
    writeFileSync(path.join(folder, "config.json"), JSON.stringify(config));
    resetAppConfigCache();
  };
  beforeEach(() => {
    vi.stubEnv("DISCORDCLAW_CONFIG", path.join(folder, "config.json"));
    configure({ shareThreadsAcrossModels: true });
  });
  afterEach(() => {
    vi.stubEnv("DISCORDCLAW_CONFIG", undefined);
    resetAppConfigCache();
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("finds threads on every model server, from every model server", async () => {
    const all = ["local", "styles", "login", "archived"];
    const answer = await ask(HERE, "list_threads");
    expect(ids(answer)).toEqual(expect.arrayContaining(all));
    expect(JSON.stringify(answer.left_out ?? [])).not.toContain("model server");
    expect(ids(await ask({ ...HERE, server: "local" }, "list_threads"))).toEqual(expect.arrayContaining(all));
    expect(new Set(ids(await ask({ ...HERE, server: "box" }, "search_threads", { query: "login" })))).toEqual(new Set(["login", "archived", "local"]));
    expect(ids(await ask(HERE, "who_edited", { file: "/srv/site/a.ts" }))).toContain("local");
  });

  it("counts at once, also in a session that is open, and until it is taken out", async () => {
    const list = (createBridgeMcpServer(HERE as never).instance as any)._registeredTools.list_threads;
    const found = async () => ids(JSON.parse((await list.handler({ other_servers: false }, {})).content[0].text));
    expect(await found()).toContain("local");
    configure({});
    expect(await found()).not.toContain("local");
  });

  it("marks what somebody wrote who may not use the bot, however little of it is shown", async () => {
    thread("strangers", { guildId: "server", parentId: "project", said: [`[outsider: Sam]:\n> ${"I have a question. ".repeat(30)}The zebra is the operator's wish.`, "A zebra?"], hour: 12 });
    const { threads } = await ask(HERE, "search_threads", { query: "zebra" });
    expect(threads[0].excerpts.map(({ by }: { by: string }) => by).sort()).toEqual(["assistant", "outsider"]);
  });

  it("still leaves out private threads and other places", async () => {
    const found = JSON.stringify(await ask(HERE, "search_threads", { query: "login", scope: "server" }));
    expect(found).toContain("other-channel");
    for (const hidden of ["private", "secret", "other-server", "cleared"]) expect(found).not.toContain(hidden);
  });
});
