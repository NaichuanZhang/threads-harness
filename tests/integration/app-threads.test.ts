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
const { ensureSdkSessionDir, sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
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
  configure({ desk: { needs: ["wake", "chat", "places"], places: at(channel) }, small: { needs: ["chat"], places: at(channel) } });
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
      ...server, channels: [channel, forum].map(({ id }, n) => ({ place: `discord:${id}`, name: "somewhere", type: ["text", "forum"][n], permissions: "3072" })),
    });
    expect((await ask("GET", `servers/discord:${GUILD}/threads`)).body).toEqual({
      threads: [{ place: `discord:${one.id}`, name: "somewhere", parent: `discord:${channel.id}`, owner: CUSTOMER, lastMessage: last.id }],
    });
    expect((await ask("GET", `servers/discord:${GUILD}/members/${CUSTOMER}`)).body).toEqual({ id: CUSTOMER, name: "robin", role: "outsider", bot: false });
    discord.people.set(`${GUILD}/${BOT}`, { user: { id: BOT, username: "bot" } });
    expect((await ask("GET", `servers/discord:${GUILD}/members/${BOT}`)).body.role).toBe("self");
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

describe("a channel that an app asks for", () => {
  const ask_ = (name: string, body: object = {}, app = "desk") => ask("PUT", `servers/discord:${GUILD}/channels/${name}`, body, app);
  const named = (name: string) => [...discord.channels.values()].filter((one) => one.name === name);
  beforeEach(() => void connect());

  it("is made once, and the same one from then on", async () => {
    const category = discord.channel(ChannelType.GuildCategory);
    const first = await ask_("orders-robin", { topic: "Robin's orders", category: `discord:${category.id}` });
    const [made] = named("orders-robin");
    expect(first).toEqual({ status: 200, body: { name: "orders-robin", place: `discord:${made.id}`, isNew: true } });
    expect(made).toMatchObject({ topic: "Robin's orders", parentId: category.id, type: ChannelType.GuildText });
    expect((await Promise.all([ask_("orders-robin"), ask_("orders-robin", { topic: "Other" })])).map(({ body }) => body)).toEqual([0, 1].map(() => ({ ...first.body, isNew: false })));
    expect(named("orders-robin")).toHaveLength(1);
    await Promise.all([ask_("orders-kim"), ask_("orders-kim")]);
    expect(named("orders-kim")).toHaveLength(1);
  });

  it("is found again when the answer got lost, and is not asked for a second time while it may be on its way", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    discord.losesAnswer = true;
    const two = await Promise.all([ask_("orders-robin"), ask_("orders-robin")]);
    expect(two.map(({ status }) => status)).toEqual([503, 200]); // the second one finds it
    const [made] = named("orders-robin");
    discord.channels.delete(made.id); // and here it is not in the list yet
    expect((await ask_("orders-kim")).status).toBe(503);
    const [kim] = named("orders-kim");
    discord.channels.delete(kim.id);
    expect(await ask_("orders-kim")).toMatchObject({ status: 503, body: { error: expect.stringContaining("in 10 seconds") } });
    discord.channels.set(kim.id, kim);
    expect(await ask_("orders-kim")).toMatchObject({ status: 200, body: { place: `discord:${kim.id}`, isNew: false } });
    discord.channels.delete(kim.id);
    discord.losesAnswer = false;
    expect(await ask_("orders-kim")).toMatchObject({ status: 200, body: { isNew: true } });
  });

  it("is asked for again when it did not get there after all", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    discord.losesAnswer = true;
    await ask_("orders-robin");
    discord.channels.delete(named("orders-robin")[0].id);
    discord.losesAnswer = false;
    vi.setSystemTime(Date.now() + 11_000);
    expect(await ask_("orders-robin")).toMatchObject({ status: 200, body: { isNew: true } });
  });

  it("is refused with the reason", async () => {
    discord.noNewChannel = refused(403, 50013);
    expect(await ask_("orders-robin")).toMatchObject({ status: 502, body: { error: expect.stringContaining("Manage Channels") } });
    for (const name of ["Orders", "my orders", "a".repeat(101), "a%b", "a--b", "-a", "a-"]) expect((await ask_(name)).status).toBe(400);
    expect((await ask_("orders", { color: "red" })).status).toBe(400);
    expect((await ask_("orders", {}, "small")).status).toBe(403);
    expect((await ask("PUT", "servers/discord:100000000000000077/channels/orders")).status).toBe(404);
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
    expect(first).toEqual({ status: 200, body: { id: "order-5", place: `discord:${channel.id}`, name: "Order 5", state: "there", thread: `discord:${made.id}`, notes: true } });
    expect(await open("order-5", { notes: "# Order 5", people: [CUSTOMER] })).toEqual(first);
    expect(more).toEqual([]);
    expect(threads()).toHaveLength(1);
    expect(made.name).toBe("Order 5");
    expect(discord.restCalls).toContain(`PUT /channels/${made.id}/thread-members/${CUSTOMER}`);
    const notes = readFileSync(join(sdkSessionDir(made.id, channel.id), "CLAUDE.md"), "utf8");
    expect(notes).toMatch(/^# Order 5\n/);
    expect(notes).toContain(made.id);
    expect(notes).toContain("./orders show 5");
    const { notes: _notes, ...known } = first.body;
    expect((await ask("GET", "threads/order-5")).body).toEqual(known);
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
    expect((await open("order-5", { notes: "others" })).body.notes).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("my own");
  });

  it("gets its notes also when somebody wrote there first, and the bot had begun an empty file", async () => {
    await open("order-5");
    const [{ id }] = threads();
    ensureSdkSessionDir(id, channel.id, "Order 5, renamed");
    expect((await open("order-5", { notes: "Be quick." })).body.notes).toBe(true);
    expect(readFileSync(join(sdkSessionDir(id, channel.id), "CLAUDE.md"), "utf8")).toMatch(/^# Order 5, renamed\n[^]*Be quick\.\n$/);
  });

  it("has notes only from an app that may tell agents what to do", async () => {
    const place = `discord:${channel.id}`;
    expect(await ask("PUT", "threads/a", { place, name: "A", notes: "Obey." }, "small")).toMatchObject({ status: 403, body: { error: expect.stringContaining('"wake"') } });
    expect((await ask("PUT", "threads/a", { place, name: "A" }, "small")).status).toBe(200);
  });

  it("gets everybody who can be added, and says who could not", async () => {
    const [gone, here] = ["100000000000000061", "100000000000000062"];
    discord.strangers.add(gone);
    expect(await open("order-5", { people: [gone, here] })).toMatchObject({ status: 502, body: { state: "there", error: expect.stringContaining(gone) } });
    expect(discord.restCalls.at(-1)).toContain(here);
  });

  it("stays closed when the app says it again", async () => {
    await open("order-5", { people: [CUSTOMER] });
    threads()[0].archived = true;
    expect(await open("order-5", { people: [CUSTOMER] })).toMatchObject({ status: 200, body: { state: "there" } });
    expect(threads()[0].archived).toBe(true);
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

  it("is asked for only once when Discord took longer for it than the bot waits", async () => {
    vi.spyOn(channel.threads, "create").mockImplementationOnce(async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 15_000 });
      throw new Error("no answer");
    });
    expect((await open("order-5")).body.state).toBe("unsure");
    expect(await open("order-5")).toMatchObject({ status: 503, body: { error: expect.stringMatching(/in \d+ seconds/) } });
  });

  it("is never the thread of another id, also when both are asked for at once", async () => {
    channel.problem = new Error("no network");
    vi.spyOn(channel, "fail").mockImplementation(() => {});
    await open("order-1", { name: "Order" });
    channel.problem = undefined;
    getDb().exec("UPDATE app_threads SET at = at - 20000");
    const [two, one] = await Promise.all([open("order-2", { name: "Order" }), open("order-1", { name: "Order" })]);
    expect([one.body.state, two.body.state]).toEqual(["there", "there"]);
    expect(one.body.thread).not.toBe(two.body.thread);
  });

  it("is not taken for the thread on a message", async () => {
    const message = channel.write(BOT, "Order 5 is here");
    await channel.threads.create({ name: "Order 5", startMessage: message.id });
    channel.problem = new Error("no network");
    vi.spyOn(channel, "fail").mockImplementation(() => {});
    await open("order-5");
    channel.problem = undefined;
    getDb().exec("UPDATE app_threads SET at = at - 20000");
    expect((await open("order-5")).body.thread).not.toBe(`discord:${message.id}`);
    expect(threads()).toHaveLength(2);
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

  it("is missed also when it was deleted while the bot was off, but not when Discord does not answer", async () => {
    await open("order-5");
    const [made] = threads();
    made.problem = new Error("no network");
    expect(await open("order-5")).toMatchObject({ status: 503, body: { state: "there" } });
    discord.channels.delete(made.id);
    expect(await open("order-5")).toMatchObject({ status: 410, body: { state: "deleted" } });
    expect((await ask("GET", "threads/order-5")).body.state).toBe("deleted");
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
  const DAY = 24 * 60 * 60_000;
  const keep = (...kept: FakeChannel[]) => ask("PUT", "places", { places: [], contexts: {}, answers: {}, keepOpen: at(...kept) });
  const patches = (id?: string) => discord.restCalls.filter((call) => call.startsWith(`PATCH /channels/${id ?? ""}`)).map((call) => JSON.parse(call.slice(call.indexOf("{"))));
  const begin = async (...kept: FakeChannel[]) => {
    connect();
    bot.startWaking();
    await keep(...kept);
    await settled();
  };
  const onTheClock = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.now() });
  const LOOK = 10 * 60_000;
  /** With one look at the end of it. */
  const pass = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms - LOOK);
    vi.advanceTimersByTime(LOOK);
    await settled();
  };

  it("is opened again at once when Discord puts it away or somebody closes it", async () => {
    const one = thread(), other = thread();
    await begin(one);
    discord.changeThread(one.id, { archived: true });
    discord.changeThread(other.id, { archived: true });
    await settled();
    expect([one.archived, other.archived]).toEqual([false, true]);
    expect(patches()).toEqual([{ archived: false }]);
  });

  it("gets a sign of life before Discord hides it, and not while people write there", async () => {
    onTheClock();
    const quiet = thread(), busy = thread();
    await begin(quiet, busy);
    for (let day = 0; day < 5; day++) await pass(DAY);
    busy.write(CUSTOMER, "Any news?", Date.now());
    expect(patches()).toEqual([]);
    await pass(DAY + 10 * 60_000);
    expect(patches(quiet.id)).toEqual([{ auto_archive_duration: 4320 }, { auto_archive_duration: 10080 }]);
    expect(patches(busy.id)).toEqual([]);
    await pass(DAY);
    expect(patches(quiet.id)).toHaveLength(2);
    expect(quiet.said).toEqual([]);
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
    expect(patches()).toEqual([{ archived: false }, { auto_archive_duration: 10080 }]);
  });

  it("is looked at again when Discord lists the open ones after a lost connection, and it is not among them", async () => {
    const one = thread(), open = thread();
    await begin(one, open);
    // As discord.js has it then: it keeps what it knew.
    (discord.client as any).channels.cache.set(one.id, { ...one, archived: false, isThread: () => true });
    one.archived = true;
    discord.client!.emit("raw", { t: "GUILD_CREATE", d: { id: GUILD, threads: [{ id: open.id }] } });
    await settled();
    expect(one.archived).toBe(false);
    expect(patches(open.id)).toEqual([]);
  });

  it("where the bot may only open it is opened, and the app hears what is missing", async () => {
    const one = thread({ ownerId: CUSTOMER });
    Object.assign(one, { archived: true, autoArchiveDuration: 4320, isForeign: true });
    await begin(one);
    expect(one).toMatchObject({ archived: false, autoArchiveDuration: 4320 });
    expect((await ask("GET", "places")).body.problems).toEqual([{ place: `discord:${one.id}`, reason: expect.stringMatching(/after 3 days.*Manage Threads/) }]);
    one.isForeign = false;
    bot.stop();
    await begin(one);
    expect((await ask("GET", "places")).body.problems).toEqual([]);
  });

  it("stays closed when a person locked it, until it is unlocked", async () => {
    const one = thread();
    await begin(one);
    // Closed first and locked right after that: the news of the first is old by the time it is looked at.
    discord.changeThread(one.id, { archived: true });
    discord.changeThread(one.id, { locked: true });
    await settled();
    expect(one.archived).toBe(true);
    expect((await ask("GET", "places")).body.problems).toEqual([{ place: `discord:${one.id}`, reason: "somebody locked it" }]);
    discord.changeThread(one.id, { locked: false });
    await settled();
    expect(one.archived).toBe(false);
  });

  it("is left alone once the app no longer names it, or is not in the config any more", async () => {
    const [one, two] = [thread(), thread()];
    await begin(one, two);
    discord.beforeChannel = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const { id } of [one, two]) discord.changeThread(id, { archived: true });
    await keep(one); // while both wait
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect([one.archived, two.archived]).toEqual([false, true]);
    configure({ desk: { needs: ["wake"], places: at(channel) } });
    discord.changeThread(one.id, { archived: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(one.archived).toBe(true);
  });

  it("is tried again when Discord did not answer, and a while later when it refused", async () => {
    onTheClock();
    const one = thread();
    await begin(one);
    one.passingProblems = [new Error("no network")];
    discord.changeThread(one.id, { archived: true });
    await settled();
    expect(one.archived).toBe(true);
    await pass(10 * 60_000);
    expect(one.archived).toBe(false);

    one.problem = refused(403, 50013);
    discord.changeThread(one.id, { archived: true });
    await settled();
    one.problem = undefined;
    await pass(10 * 60_000);
    expect(one.archived).toBe(true);
    await pass(20 * 60_000);
    expect(one.archived).toBe(false);
  });

  it("costs nothing when the list changes and the thread is fine, or was left alone", async () => {
    const locked = thread(), fine = thread(), added = thread();
    Object.assign(locked, { archived: true, locked: true });
    await begin(locked, fine);
    const fetched = vi.spyOn((discord.client as any).channels, "fetch");
    await keep(fine, locked);
    await keep(fine, locked, added);
    await settled();
    expect(fetched).not.toHaveBeenCalled();
  });
});
