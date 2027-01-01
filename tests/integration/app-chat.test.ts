// What an app can see of its places: the events, the messages, and what the agent does.
// Discord and the sessions are stand-ins here. With the real ones: app-chat-end-to-end.test.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, GUILD, refused, type FakeChannel } from "../helpers/fake-discord.js";

const { agent } = vi.hoisted(() => ({ agent: { open: [] as { channelId: string; model: string }[], busy: false, asks: false } }));
vi.mock("../../src/sdk/index.js", () => ({ activeSdkSessions: () => agent.open, isSdkSessionBusy: () => agent.busy }));
vi.mock("../../src/sdk/unasked-turn.js", () => ({ submitUnasked: () => {} }));
vi.mock("../../src/agent/questions.js", () => ({ isWaitingForAnswer: () => agent.asks }));

const { getDb, initDb } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { threadEvents } = await import("../../src/shared/thread-events.js");
const { AppInterface } = await import("../../src/interface/index.js");
const { pruneEvents } = await import("../../src/interface/event-store.js");

vi.stubEnv("DISCORDCLAW_CONFIG", join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key"); // without one the bot is for its operator alone

const OPERATOR = "100000000000000001", ALLOWED = "100000000000000002", STRANGER = "100000000000000003";
const DAY = 24 * 60 * 60 * 1000;

let discord: FakeDiscord;
let channel: FakeChannel;
let thread: FakeChannel;
let bot: InstanceType<typeof AppInterface>;

let version = 0;
function configure(apps: object): void {
  // Another size each time: the file is read again when its time or its size has changed.
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [ALLOWED] }, apps }) + " ".repeat(++version));
  resetAppConfigCache();
}
const allow = (...places: string[]) => configure({ desk: { needs: ["chat"], places: places.map((id) => `discord:${id}`) } });

function start(): void {
  bot = new AppInterface(discord.connect(), discord.poster());
}

beforeEach(() => {
  initDb();
  for (const table of ["app_events", "config"]) getDb().exec(`DELETE FROM ${table}`);
  agent.open = [];
  agent.busy = agent.asks = false;
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  thread = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
  allow(channel.id);
  start();
});
afterEach(() => {
  bot.stop();
  vi.useRealTimers();
});

const get = (address: string, app: string | undefined = "desk") => {
  const [path, query] = address.split("?");
  return bot.routes.handle({ method: "GET", path: path.split("/"), query: new URLSearchParams(query), app, body: async () => ({}) }) as Promise<{ status: number; body: any }>;
};
const now = async (): Promise<string> => (await get("events")).body.cursor;
const since = async (cursor: string, more = "") => (await get(`events?after=${cursor}${more}`)).body as { events: any[]; cursor: string };
const packet = (t: string, d?: object) => void discord.client!.emit("raw", { t, d });
/** Everything that was sent is recorded. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("the events", () => {
  it("begin now, say who wrote what and where, and each comes once", async () => {
    const start = await now();
    const first = thread.write(STRANGER, "Hello");
    thread.write(OPERATOR, "Hi", undefined, first.id);
    thread.write(ALLOWED, "Hey");
    channel.write(BOT, "I am here");
    await settled();

    const { events: all, cursor } = await since(start);
    expect(all.map(({ type, place, parent, message }) => [type, place, parent, message.author.role, message.text])).toEqual([
      ["message.new", `discord:${thread.id}`, `discord:${channel.id}`, "outsider", "Hello"],
      ["message.new", `discord:${thread.id}`, `discord:${channel.id}`, "operator", "Hi"],
      ["message.new", `discord:${thread.id}`, `discord:${channel.id}`, "allowed", "Hey"],
      ["message.new", `discord:${channel.id}`, undefined, "self", "I am here"],
    ]);
    expect(all[1].message).toEqual({ id: expect.any(String), at: expect.any(String), text: "Hi", replyTo: first.id, author: { id: OPERATOR, name: "someone", role: "operator", bot: false } });
    expect(await since(cursor)).toEqual({ events: [], cursor });
  });

  it("come in pages", async () => {
    let cursor = await now();
    for (const text of ["1", "2", "3"]) thread.write(STRANGER, text);
    await settled();
    const pages: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const page = await since(cursor, "&limit=2");
      pages.push(page.events.map(({ message }) => message.text));
      cursor = page.cursor;
    }
    expect(pages).toEqual([["1", "2"], ["3"], []]);
  });

  it("tell of changes, but not of the previews Discord adds or of the bot's own status lines and reactions", async () => {
    const start = await now();
    const where = { id: "1", channel_id: thread.id, guild_id: GUILD };
    const author = { id: STRANGER, username: "someone" };
    packet("MESSAGE_UPDATE", { ...where, content: "Hello!", edited_timestamp: "2030-01-01T00:00:00.000000+00:00", author });
    packet("MESSAGE_UPDATE", { ...where, embeds: [{ url: "https://example.com" }], author });
    // The preview of the link in it is there now, or somebody pinned it.
    packet("MESSAGE_UPDATE", { ...where, content: "Hello!", edited_timestamp: "2030-01-01T00:00:00.000000+00:00", author });
    packet("MESSAGE_UPDATE", { ...where, content: "-# ✅ 3 files read", edited_timestamp: "2030-01-01T00:00:00.000000+00:00", author: { id: BOT } });
    packet("MESSAGE_CREATE", { ...where, type: 18, content: "a new thread", author });
    const reaction = { user_id: OPERATOR, channel_id: thread.id, message_id: "1", emoji: { id: null, name: "👍" } };
    packet("MESSAGE_REACTION_ADD", reaction);
    packet("MESSAGE_REACTION_ADD", { ...reaction, user_id: BOT });
    packet("MESSAGE_REACTION_REMOVE", reaction);
    packet("MESSAGE_REACTION_REMOVE_EMOJI", { ...reaction, user_id: undefined });
    packet("MESSAGE_REACTION_REMOVE_ALL", { ...reaction, user_id: undefined, emoji: undefined });
    packet("MESSAGE_DELETE", where);
    packet("MESSAGE_DELETE_BULK", { ids: ["2", "3"], channel_id: thread.id, guild_id: GUILD });
    packet("TYPING_START", where);
    await settled();
    expect((await since(start)).events.map(({ at, place, parent, ...event }) => event)).toEqual([
      { type: "message.edited", message: { id: "1", editedAt: "2030-01-01T00:00:00.000Z", text: "Hello!", author: { id: STRANGER, name: "someone", role: "outsider", bot: false } } },
      { type: "reaction.added", message: { id: "1" }, emoji: "👍", by: { id: OPERATOR, role: "operator" } },
      { type: "reaction.removed", message: { id: "1" }, emoji: "👍", by: { id: OPERATOR, role: "operator" } },
      { type: "reaction.removed", message: { id: "1" }, emoji: "👍" },
      { type: "reaction.removed", message: { id: "1" } },
      { type: "message.deleted", message: { id: "1" } },
      { type: "message.deleted", message: { id: "2" } },
      { type: "message.deleted", message: { id: "3" } },
    ]);
  });

  it("say what a message brings besides text", async () => {
    const start = await now();
    const file = { filename: "plan.pdf", url: "https://example.com/plan.pdf", size: 12, content_type: "application/pdf" };
    const base = { id: "1", channel_id: thread.id, guild_id: GUILD, type: 0, content: "", author: { id: STRANGER, username: "x", global_name: "Someone" } };
    packet("MESSAGE_CREATE", { ...base, attachments: [file], mentions: [{ id: BOT }] });
    packet("MESSAGE_CREATE", { ...base, embeds: [{ title: "Red", description: "main failed" }] });
    packet("MESSAGE_CREATE", { ...base, message_reference: { message_id: "5", type: 1 }, message_snapshots: [{ message: { content: "Look", attachments: [file] } }] });
    await settled();
    const files = [{ name: "plan.pdf", url: "https://example.com/plan.pdf", bytes: 12, type: "application/pdf" }];
    const author = { id: STRANGER, name: "Someone", role: "outsider", bot: false };
    expect((await since(start)).events.map(({ message }) => message)).toEqual([
      { id: "1", author, text: "", files, mentions: [BOT] },
      { id: "1", author, text: "[Embed: Red — main failed]" },
      { id: "1", author, text: "", forwarded: [{ text: "Look", files }] },
    ]);
  });

  it("tell what an agent does", async () => {
    const start = await now();
    const channelId = thread.id;
    // As the session says it. Its thread may be gone by now.
    const at = { channelId, parentId: channel.id, guildId: GUILD };
    const figures = { model: "claude-opus-5-5", inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 0.5, durationMs: 6 };
    threadEvents.emit("started", { ...at, by: { kind: "person", id: OPERATOR } });
    threadEvents.emit("asking", { channelId: "btw:7", askedIn: channelId, question: "Which one?", options: ["a", "b"] });
    threadEvents.emit("settled", { askedIn: channelId, how: "answered" });
    await settled();
    discord.channels.delete(channelId);
    (discord.client!.channels as { cache: Map<string, unknown> }).cache.delete(channelId);
    threadEvents.emit("used", { ...at, figures });
    threadEvents.emit("ended", { ...at, how: "done", by: { kind: "person", id: OPERATOR } });
    threadEvents.emit("ended", { ...at, how: "error" }); // refused: nothing had begun
    await settled();
    expect((await since(start)).events.map(({ at, place, parent, ...event }) => event)).toEqual([
      { type: "turn.started", by: { kind: "person", id: OPERATOR } },
      { type: "question.asked", question: "Which one?", options: ["a", "b"] },
      { type: "question.answered", how: "answered" },
      { type: "used", ...figures },
      { type: "turn.ended", how: "done", by: { kind: "person", id: OPERATOR } },
    ]);
  });

  it("are only those of the app's places, and nothing is kept while no app wants any", async () => {
    const elsewhere = discord.channel(ChannelType.GuildText, { guildId: "100000000000000021" });
    const apart = discord.channel(ChannelType.PublicThread, { parentId: elsewhere.id, guildId: "100000000000000021" });
    const dm = discord.dm(STRANGER);
    configure({
      desk: { needs: ["chat"], places: [`discord:${thread.id}`, `discord:${dm.id}`] },
      other: { needs: ["chat"], places: ["discord:100000000000000021"] },
      waker: { needs: ["wake"], places: [`discord:${channel.id}`] },
    });
    bot.stop();
    start(); // the one before knows none of these
    const begin = await now();
    const before = (getDb().prepare("SELECT count(*) AS n FROM app_events").get() as { n: number }).n;
    channel.write(STRANGER, "in the channel");
    thread.write(STRANGER, "in the thread");
    apart.write(STRANGER, "on the other server");
    dm.write(STRANGER, "in private");
    await settled();
    const texts = async (app: string) => (await get(`events?after=${begin}`, app)).body.events?.map((event: any) => event.message.text);
    expect(await texts("desk")).toEqual(["in the thread", "in private"]);
    expect(await texts("other")).toEqual(["on the other server"]);
    expect((await get(`events?after=${begin}`, "waker"))).toMatchObject({ status: 403, body: { error: 'the app "waker" does not have the need "chat"' } });
    expect(getDb().prepare("SELECT count(*) AS n FROM app_events").get()).toEqual({ n: before + 3 });

    configure({});
    thread.write(STRANGER, "after that");
    await settled();
    expect(getDb().prepare("SELECT count(*) AS n FROM app_events").get()).toEqual({ n: before + 3 });
  });

  it("of agents reach an app that has the whole server", async () => {
    allow(GUILD);
    const begin = await now();
    threadEvents.emit("started", { channelId: thread.id, parentId: channel.id, guildId: GUILD, by: { kind: "agent" } });
    await settled();
    expect((await since(begin)).events).toMatchObject([{ type: "turn.started", parent: `discord:${channel.id}`, by: { kind: "agent" } }]);
  });

  it("of a thread that discord.js knows without its channel are not lost", async () => {
    const begin = await now();
    const old = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
    (discord.client!.channels as { cache: Map<string, unknown> }).cache.set(old.id, { isThread: () => true, parentId: null });
    old.write(STRANGER, "Hello");
    await settled();
    expect((await since(begin)).events.map(({ parent }) => parent)).toEqual([`discord:${channel.id}`]);
  });

  it("leave out what only one person gets to see, and have what a bot answers to a command", async () => {
    const begin = await now();
    const said = { channel_id: thread.id, guild_id: GUILD, author: { id: STRANGER, username: "ci", bot: true } };
    packet("MESSAGE_CREATE", { ...said, id: "1", type: 20, content: "Deployed." });
    packet("MESSAGE_CREATE", { ...said, id: "2", type: 0, content: "Your balance is 5.", flags: 64 });
    await settled();
    expect((await since(begin)).events.map(({ message }) => message.text)).toEqual(["Deployed."]);
  });

  it("of an old thread come in order, although its channel has to be asked for first", async () => {
    const begin = await now();
    const old = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
    discord.beforeChannel = () => new Promise((resolve) => setTimeout(resolve, 30));
    old.write(STRANGER, "first");
    thread.write(STRANGER, "second");
    await vi.waitFor(async () => expect((await since(begin)).events.map(({ message }) => message.text)).toEqual(["first", "second"]));
  });

  it("have a gap where some may be missing: a start, a lost connection, and a thread nobody can place", async () => {
    const begin = await now();
    packet("READY", {});
    packet("READY", {});
    const old = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
    old.passingProblems = [new Error("fetch failed")];
    old.write(STRANGER, "lost");
    old.write(STRANGER, "not lost");
    await settled();
    expect((await since(begin)).events.map(({ type, reason, message }) => [type, reason ?? message.text])).toEqual([
      ["gap", "the bot was not running"],
      ["gap", "the connection to Discord was lost"],
      ["gap", "something could not be recorded"],
      ["message.new", "not lost"],
    ]);
  });
});

describe("waiting for an event", () => {
  it("ends with the first one of the app's places", async () => {
    const begin = await now();
    const elsewhere = discord.channel(ChannelType.GuildText);
    const waiting = since(begin, "&wait=20");
    elsewhere.write(STRANGER, "not for this app");
    await settled();
    thread.write(STRANGER, "Hello");
    expect((await waiting).events).toHaveLength(1);
  });

  it("ends with nothing when the time is over, or when the bot goes down", async () => {
    const begin = await now();
    const at = Date.now();
    expect((await since(begin, "&wait=1")).events).toEqual([]);
    expect(Date.now() - at).toBeGreaterThan(900);
    const waiting = since(begin, "&wait=30");
    await settled();
    bot.stop();
    expect((await waiting).events).toEqual([]);
  });
});

describe("a cursor", () => {
  it("that is too old is refused, with one to go on from", async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["Date"] });
    const begin = await now();
    thread.write(STRANGER, "long ago");
    await settled();
    const between = await now();
    vi.setSystemTime(Date.UTC(2030, 0, 1) + 6 * DAY);
    thread.write(STRANGER, "later");
    await settled();
    pruneEvents();
    expect((await since(begin)).events).toHaveLength(2);

    vi.setSystemTime(Date.UTC(2030, 0, 1) + 8 * DAY);
    pruneEvents();
    pruneEvents(); // the second time there is nothing to remove
    const reply = await get(`events?after=${begin}`);
    expect(reply).toMatchObject({ status: 410, body: { error: expect.stringContaining("read the messages of your places again"), cursor: await now() } });
    expect((await since(between)).events.map(({ message }) => message.text)).toEqual(["later"]);
  });

  it("of an app that was out of the config for a while leads to a gap, because nothing was kept for it", async () => {
    const begin = await now();
    configure({});
    thread.write(STRANGER, "nobody records this");
    await settled();
    allow(channel.id);
    thread.write(STRANGER, "but this");
    await settled();
    expect((await since(begin)).events.map(({ type }) => type)).toEqual(["gap", "message.new"]);
  });

  it.each(["", "abc", "abcd1234-0", "abcd1234-1e3"])("%j of somewhere else is refused", async (cursor) => {
    await now();
    expect((await get(`events?after=${cursor}`)).status).toBe(410);
  });

  it("from the future is refused: the database is an older one", async () => {
    const [list, n] = (await now()).split("-");
    expect((await get(`events?after=${list}-${Number(n) + 1}`)).status).toBe(410);
  });
});

describe("a place", () => {
  it("is described with what its agent does", async () => {
    const last = thread.write(STRANGER, "Hello");
    const place = async () => (await get(`places/discord:${thread.id}`)).body;
    expect(await place()).toMatchObject({ place: `discord:${thread.id}`, kind: "thread", name: "somewhere", parent: `discord:${channel.id}`, owner: BOT, lastMessage: last.id, agent: { state: "none" } });
    agent.open = [{ channelId: thread.id, model: "claude-opus-5-5" }];
    expect((await place()).agent).toEqual({ state: "idle", model: "claude-opus-5-5" });
    agent.busy = true;
    expect((await place()).agent.state).toBe("working");
    agent.asks = true;
    expect((await place()).agent.state).toBe("waiting");
    expect((await get(`places/discord:${channel.id}`)).body).toMatchObject({ kind: "channel", type: "text", agent: { state: "none" } });
    Object.assign(thread, { archived: true, locked: true });
    expect(await place()).toMatchObject({ archived: true, locked: true });
  });

  it("can be read, oldest first and from a message on", async () => {
    const [first] = ["1", "2", "3"].map((text) => thread.write(STRANGER, text));
    const read = async (query = "") => (await get(`places/discord:${thread.id}/messages${query}`)).body;
    const texts = ({ messages }: { messages: { text: string }[] }) => messages.map(({ text }) => text);
    const newest = await read("?limit=2");
    expect(texts(newest)).toEqual(["2", "3"]);
    expect(newest).not.toHaveProperty("more");
    const page = await read(`?after=${first.id}&limit=1`);
    expect([texts(page), page.more]).toEqual([["2"], true]);
    const rest = await read(`?after=${page.last}`);
    expect([texts(rest), rest.more]).toEqual([["3"], false]);
    expect(await read(`?after=${rest.last}`)).toEqual({ messages: [], last: rest.last, more: false });
    // The same as in the event.
    expect(rest.messages[0]).toEqual({ id: rest.last, at: expect.any(String), text: "3", author: { id: STRANGER, name: "someone", role: "outsider", bot: false } });
  });

  it("has each message by itself, with its reactions", async () => {
    const { id } = thread.write(STRANGER, "Hello");
    thread.messageList[0].raw = { reactions: [{ count: 2, me: true, emoji: { id: null, name: "👀" } }, { count: 1, me: false, emoji: { id: "100000000000000066", name: "party" } }] };
    expect((await get(`places/discord:${thread.id}/messages/${id}`)).body).toMatchObject({
      id, text: "Hello", reactions: [{ emoji: "👀", count: 2, mine: true }, { emoji: "party:100000000000000066", count: 1, mine: false }],
    });
    expect((await get(`places/discord:${thread.id}/messages/100000000000000077`)).status).toBe(404);
    expect((await get(`places/discord:${thread.id}/messages/first`)).status).toBe(400);
  });

  it("can be read with what Discord says by itself", async () => {
    thread.write(STRANGER, "");
    thread.write(STRANGER, "Hello");
    thread.messageList[0].raw = { type: 7 };
    const read = async (query = "") => (await get(`places/discord:${thread.id}/messages${query}`)).body.messages.map(({ text, notice }: any) => notice ?? text);
    expect(await read()).toEqual(["Hello"]);
    expect(await read("?notices=1")).toEqual(["userJoin", "Hello"]);
  });

  it.each([
    ["without an app", 400, "places/discord:1", ""],
    ["of an app that is not in the config", 403, "places/THREAD", "stranger"],
    ["for a place that is not listed", 403, "places/ELSEWHERE", "desk"],
    ["for its messages", 403, "places/ELSEWHERE/messages", "desk"],
    ["for a place that is gone", 404, "places/discord:100000000000000077", "desk"],
    ["for something that is no place", 400, "places/general", "desk"],
    ["with a limit that is too high", 400, "places/THREAD/messages?limit=101", "desk"],
    ["with a word nobody knows", 400, "events?since=1", "desk"],
    ["for something else of a place", 404, "places/THREAD/members", "desk"],
    ["for the places of an app that does not keep any", 403, "places", "desk"],
  ])("a request %s is refused with %i", async (_what, status, address, app) => {
    const elsewhere = discord.channel(ChannelType.PublicThread, { parentId: discord.channel(ChannelType.GuildText).id });
    const reply = await get(address.replace("THREAD", `discord:${thread.id}`).replace("ELSEWHERE", `discord:${elsewhere.id}`), app);
    expect(reply).toMatchObject({ status, body: { error: expect.any(String) } });
  });

  it("that Discord does not answer for is not gone", async () => {
    thread.problem = new Error("fetch failed");
    expect(await get(`places/discord:${thread.id}`)).toMatchObject({ status: 503, body: { error: "Discord does not answer" } });
    thread.problem = refused(403, 50001);
    expect((await get(`places/discord:${thread.id}`)).status).toBe(404);
  });
});
