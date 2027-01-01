// Threads and servers for apps: what the bot knows of a server, threads that an app opens and
// names, and those that stay open. Discord is a stand-in here; what is really sent is in app-post.test.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, GUILD, refused, type FakeChannel } from "../helpers/fake-discord.js";

vi.mock("../../src/sdk/index.js", () => ({ activeSdkSessions: () => [], isSdkSessionBusy: () => false }));
vi.mock("../../src/sdk/unasked-turn.js", () => ({ submitUnasked: () => {} }));

const { getDb, initDb } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
const { AppInterface } = await import("../../src/interface/index.js");

vi.stubEnv("DISCORDCLAW_CONFIG", join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");

const OPERATOR = "100000000000000001", CUSTOMER = "100000000000000003";
const at = (...channels: { id: string }[]) => channels.map(({ id }) => `discord:${id}`);

let discord: FakeDiscord;
let channel: FakeChannel;
let bot: InstanceType<typeof AppInterface>;
let version = 0;

function configure(apps: object, more: object = {}): void {
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR }, apps, ...more }) + " ".repeat(++version));
  resetAppConfigCache();
}
const thread = (options: object = {}) => discord.channel(ChannelType.PublicThread, { parentId: channel.id, ...options });
const connect = () => void (bot = new AppInterface(discord.connect(), discord.poster()));

beforeEach(() => {
  initDb();
  for (const table of ["app_events", "app_threads", "app_places", "config"]) getDb().exec(`DELETE FROM ${table}`);
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  discord.servers = [{ id: GUILD, name: "Home", available: true, permissions: 8n }];
  configure({ desk: { needs: ["chat", "places"], places: at(channel) }, small: { needs: ["chat"], places: at(channel) } });
});
afterEach(() => {
  bot.stop();
  vi.useRealTimers();
});

const ask = (method: string, path: string, body: object = {}, app = "desk") =>
  bot.routes.handle({ method, path: path.split("/"), query: new URLSearchParams(), app, body: async () => body }) as Promise<{ status: number; body: any }>;
const open = (id: string, more: object = {}) => ask("PUT", `threads/${id}`, { place: `discord:${channel.id}`, name: "Order 5", ...more });
const threads = () => [...discord.channels.values()].filter((one) => one.isThread());
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("a server", () => {
  it("is described with its channels, open threads and people", async () => {
    const forum = discord.channel(ChannelType.GuildForum);
    const one = thread({ ownerId: CUSTOMER });
    Object.assign(thread(), { archived: true });
    const last = one.write(CUSTOMER, "Hello");
    discord.people.set(`${GUILD}/${CUSTOMER}`, { user: { id: CUSTOMER, username: "robin" } });
    connect();

    const server = { place: `discord:${GUILD}`, name: "Home", permissions: "8" };
    expect((await ask("GET", "servers")).body).toEqual({ servers: [server] });
    expect((await ask("GET", `servers/discord:${GUILD}`)).body).toEqual({
      ...server, channels: [{ place: `discord:${channel.id}`, name: "somewhere", type: "text" }, { place: `discord:${forum.id}`, name: "somewhere", type: "forum" }],
    });
    expect((await ask("GET", `servers/discord:${GUILD}/threads`)).body).toEqual({
      threads: [{ place: `discord:${one.id}`, name: "somewhere", parent: `discord:${channel.id}`, owner: CUSTOMER, lastMessage: last.id }],
    });
    expect((await ask("GET", `servers/discord:${GUILD}/members/${CUSTOMER}`)).body).toEqual({ id: CUSTOMER, name: "robin", role: "outsider", bot: false });
    expect((await ask("GET", "bot")).body).toEqual({ id: BOT, name: undefined, operator: OPERATOR, invite: expect.stringContaining(`client_id=${BOT}`) });
  });

  it("is not for an app without the need, and a stranger to the bot is none", async () => {
    connect();
    expect((await ask("GET", "servers", {}, "small")).status).toBe(403);
    expect((await ask("GET", "bot", {}, "small")).status).toBe(200);
    expect((await ask("GET", "bot", {}, "nobody")).status).toBe(403);
    expect((await ask("GET", "servers/discord:100000000000000077")).status).toBe(404);
    expect((await ask("GET", `servers/discord:${GUILD}/members/${CUSTOMER}`)).status).toBe(404);
    discord.servers[0].available = false;
    bot.stop();
    connect();
    expect((await ask("GET", `servers/discord:${GUILD}`)).status).toBe(503);
  });
});

describe("a thread that an app opens", () => {
  beforeEach(() => {
    connect();
    Object.assign(discord, { clock: Date.now() }); // threads are found by when they were made
  });

  it("is there once, however often the app asks, with its notes and people", async () => {
    const first = await open("order-5", { notes: "# Order 5\nRun `./orders show 5`.", people: [CUSTOMER] });
    const [made, ...more] = threads();
    expect(first).toEqual({ status: 200, body: { id: "order-5", place: `discord:${channel.id}`, name: "Order 5", state: "there", thread: `discord:${made.id}` } });
    expect(await open("order-5", { notes: "# Order 5", people: [CUSTOMER] })).toEqual(first);
    expect(more).toEqual([]);
    expect(threads()).toHaveLength(1);
    expect(made.name).toBe("Order 5");
    expect(discord.restCalls).toContain(`PUT /channels/${made.id}/thread-members/${CUSTOMER}`);
    const notes = readFileSync(join(sdkSessionDir(made.id, channel.id), "CLAUDE.md"), "utf8");
    expect(notes).toMatch(/^# Order 5\n/);
    expect(notes).toContain(made.id);
    expect(notes).toContain("./orders show 5");
    expect((await ask("GET", "threads/order-5")).body).toEqual(first.body);
    expect((await ask("GET", "threads/order-5", {}, "small")).status).toBe(404);
    await open("order-6");
    expect(threads()).toHaveLength(2);
  });

  it("keeps the notes that its agent has written meanwhile", async () => {
    await open("order-5");
    const file = join(sdkSessionDir(threads()[0].id, channel.id), "CLAUDE.md");
    expect(existsSync(file)).toBe(false);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "my own");
    await open("order-5", { notes: "others" });
    expect(readFileSync(file, "utf8")).toBe("my own");
  });

  it("is looked for when Discord did not say whether it is there, and not opened twice", async () => {
    channel.lostReceipts = [new Error("no answer")];
    expect(await open("order-5")).toMatchObject({ status: 503, body: { state: "unsure" } });
    expect((await ask("GET", "threads/order-5")).body).toMatchObject({ state: "unsure", thread: null });
    expect(await open("order-5")).toMatchObject({ status: 200, body: { state: "there", thread: `discord:${threads()[0].id}` } });
    expect(threads()).toHaveLength(1);
  });

  it("is asked for again when it did not get there, but not before that is sure", async () => {
    channel.lostReceipts = [new Error("no answer")];
    await open("order-5");
    discord.channels.delete(threads()[0].id);
    expect(await open("order-5")).toMatchObject({ status: 503, body: { state: "unsure", error: expect.stringMatching(/in \d+ seconds/) } });
    getDb().exec("UPDATE app_threads SET at = at - 20000");
    expect((await open("order-5")).status).toBe(200);
    expect(threads()).toHaveLength(1);
  });

  it("is not taken for another one of the same name", async () => {
    await open("order-5");
    channel.lostReceipts = [new Error("no answer")];
    await open("order-6");
    const second = threads()[1];
    expect((await open("order-6")).body.thread).toBe(`discord:${second.id}`);
  });

  it("can be refused, and asked for again", async () => {
    channel.problem = refused(403, 50013);
    vi.spyOn(channel, "fail").mockImplementation(() => {});
    expect(await open("order-5")).toMatchObject({ status: 502, body: { state: "failed", error: expect.stringContaining("permission") } });
    channel.problem = undefined;
    expect((await open("order-5")).status).toBe(200);
  });

  it("does not come back when somebody deleted it", async () => {
    await open("order-5");
    const [{ id }] = threads();
    discord.client!.emit("raw", { t: "THREAD_DELETE", d: { id } });
    await settled();
    expect(await open("order-5")).toMatchObject({ status: 410, body: { state: "deleted" } });
  });

  it("is refused where there can be none", async () => {
    const forum = discord.channel(ChannelType.GuildForum), elsewhere = discord.channel(ChannelType.GuildText), inside = thread();
    configure({ desk: { needs: ["chat", "places"], places: at(channel, forum) } });
    expect((await open("a", { place: `discord:${forum.id}` })).status).toBe(400);
    expect((await open("a", { place: `discord:${elsewhere.id}` })).status).toBe(403);
    vi.spyOn(inside as any, "threads", "get").mockReturnValue(undefined);
    expect((await open("a", { place: `discord:${inside.id}` })).status).toBe(400);
    expect((await open("a", { name: "" })).status).toBe(400);
    await open("b");
    configure({ desk: { needs: ["chat"], places: at(channel, elsewhere) } });
    expect((await open("b", { place: `discord:${elsewhere.id}` })).status).toBe(409);
  });
});

describe("the name of a thread", () => {
  beforeEach(connect);
  const rename = (id: string, name: string) => ask("PUT", `places/discord:${id}/name`, { name });

  it("can be changed, and the same name again asks Discord nothing", async () => {
    const one = thread();
    expect(await rename(one.id, "Order 5, paid")).toEqual({ status: 200, body: { name: "Order 5, paid" } });
    expect(one.name).toBe("Order 5, paid");
    vi.spyOn(one, "fail").mockImplementation(() => {});
    one.problem = refused(403, 50013);
    expect((await rename(one.id, "Order 5, paid")).status).toBe(200);
    expect(await rename(one.id, "New")).toMatchObject({ status: 502, body: { error: expect.stringContaining("permission") } });
    one.problem = Object.assign(new Error("too many"), { retryAfter: 90_000 });
    expect(await rename(one.id, "New")).toMatchObject({ status: 503, body: { error: expect.stringContaining("90 seconds") } });
    one.problem = undefined;
    expect((await rename(channel.id, "New")).status).toBe(400);
    expect((await ask("PUT", `places/discord:${one.id}/name`, { name: "New" }, "small")).status).toBe(403);
  });
});

describe("a thread that stays open", () => {
  const keep = (...kept: FakeChannel[]) => ask("PUT", "places", { places: [], contexts: {}, answers: {}, keepOpen: at(...kept) });
  const patches = () => discord.restCalls.filter((call) => call.startsWith("PATCH"));

  it("is opened again at once when Discord puts it away or somebody closes it", async () => {
    const one = thread(), other = thread();
    connect();
    bot.startWaking();
    await keep(one);
    discord.changeThread(one.id, { archived: true });
    discord.changeThread(other.id, { archived: true });
    await settled();
    expect([one.archived, other.archived]).toEqual([false, true]);
    expect(patches()).toEqual([`PATCH /channels/${one.id} {"archived":false}`]);
  });

  it("is opened when the bot comes back and finds it closed, and from then on stays for a week", async () => {
    const one = thread(), fine = thread();
    connect();
    await keep(one, fine);
    bot.stop();
    Object.assign(one, { archived: true, autoArchiveDuration: 1440 });
    connect();
    bot.startWaking();
    await settled();
    expect(one).toMatchObject({ archived: false, autoArchiveDuration: 10080 });
    expect(patches()).toEqual([`PATCH /channels/${one.id} {"archived":false,"auto_archive_duration":10080}`]);
  });

  it("is opened as soon as the app says so, also where only that is allowed", async () => {
    const one = thread({ ownerId: CUSTOMER });
    Object.assign(one, { archived: true, autoArchiveDuration: 1440, isForeign: true });
    connect();
    bot.startWaking();
    await keep(one);
    await settled();
    expect(one).toMatchObject({ archived: false, autoArchiveDuration: 1440 });
  });

  it("stays closed when a person locked it, until it is unlocked", async () => {
    const one = thread();
    connect();
    bot.startWaking();
    await keep(one);
    discord.changeThread(one.id, { archived: true, locked: true });
    await settled();
    expect(one.archived).toBe(true);
    discord.changeThread(one.id, { locked: false });
    await settled();
    expect(one.archived).toBe(false);
  });

  it("is left alone once the app no longer names it", async () => {
    const one = thread();
    connect();
    bot.startWaking();
    await keep(one);
    await keep();
    discord.changeThread(one.id, { archived: true });
    await settled();
    expect(one.archived).toBe(true);
  });

  it("is tried again when Discord did not answer, and a while later when it refused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const one = thread();
    connect();
    bot.startWaking();
    await keep(one);
    one.passingProblems = [new Error("no network")];
    discord.changeThread(one.id, { archived: true });
    await settled();
    expect(one.archived).toBe(true);
    vi.advanceTimersByTime(10 * 60_000);
    await settled();
    expect(one.archived).toBe(false);

    one.problem = refused(403, 50013);
    discord.changeThread(one.id, { archived: true });
    await settled();
    one.problem = undefined;
    vi.advanceTimersByTime(60 * 60_000);
    await settled();
    expect(one.archived).toBe(true);
    vi.advanceTimersByTime(6 * 60 * 60_000);
    await settled();
    expect(one.archived).toBe(false);
  });
});
