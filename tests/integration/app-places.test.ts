// An app that keeps its own places (the need "places"): what it may say, what counts of it
// beside the config and other apps, and that no mistake mixes what was kept apart.
// Discord and the agents are stand-ins here. With the real ones: app-places-end-to-end.test.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, GUILD, type FakeChannel } from "../helpers/fake-discord.js";

const { agent } = vi.hoisted(() => ({ agent: { outcome: "anew" as string | null, refuses: false, retuned: 0, failure: undefined as object | undefined } }));
/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works, unless there is a `failure`. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => agent.failure }));
vi.mock("../../src/sdk/index.js", async (original) => ({
  ...((await original()) as object),
  applySdkModel: async () => {
    if (agent.refuses) throw new Error("no such model");
    return agent.outcome;
  },
  applySdkTuning: async () => void (agent.retuned += 1),
}));

const { getDb, initDb, getChannelConfig, setChannelConfig } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { getAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { answersIn } = await import("../../src/shared/access.js");
const { contextOf } = await import("../../src/sdk/context.js");
const { needKnownProfiles } = await import("../../src/sdk/agent-setup.js");
const { isForBot, setMessageClient } = await import("../../src/bot/messages.js");
const { bringMemoryAlong } = await import("../../src/memory/bring-along.js");
const { allKept, forgetPlaces } = await import("../../src/interface/place-store.js");
const { AppInterface } = await import("../../src/interface/index.js");

vi.stubEnv("DISCORDCLAW_CONFIG", join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS", "MENTION_ONLY_GUILD_IDS"]) vi.stubEnv(name, undefined);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");

const OPERATOR = "100000000000000001";
const KEEPS = { needs: ["wake", "chat", "places"] };
const at = (...ids: string[]) => ids.map((id) => `discord:${id}`);
const many = (count: number) => Array.from({ length: count }, (_, n) => `discord:${100000000000000000n + BigInt(n)}`);

let discord: FakeDiscord;
let channel: FakeChannel;
let [one, two, other]: FakeChannel[] = [];
let bot: InstanceType<typeof AppInterface>;
let version = 0;

function configure(over: { apps?: object; discord?: object; [key: string]: unknown } = {}): void {
  const { discord: more, ...rest } = over;
  const config = { discord: { operatorUserId: OPERATOR, ...more }, apps: { inbox: KEEPS }, ...rest };
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify(config) + " ".repeat(++version)); // another size, so that it is read again
  resetAppConfigCache();
}
const start = () => (bot = new AppInterface(discord.connect(), discord.poster()));

beforeEach(() => {
  initDb();
  for (const table of ["app_places", "app_events", "open_lists", "config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
  Object.assign(agent, { outcome: "anew", refuses: false, retuned: 0, failure: undefined });
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  [one, two, other] = [1, 2, 3].map(() => discord.channel(ChannelType.PublicThread, { parentId: channel.id }));
  configure();
  start();
});
afterEach(() => bot.stop());

const ask = (method: string, path: string, body?: unknown, app = "inbox") =>
  bot.routes.handle({ method, path: path.split("/"), app, body: async () => body }) as Promise<{ status: number; body: any }>;
const keep = (kept: object, app?: string) => ask("PUT", "places", { places: [], contexts: {}, answers: {}, ...kept }, app);
const spot = (thread: FakeChannel) => ({ channelId: thread.id, parentId: thread.parentId, guildId: GUILD });
const nameAt = (thread: FakeChannel) => contextOf(spot(thread))?.name;

describe("what an app may say", () => {
  it("is nothing without the need, and not for an app that is not in the config", async () => {
    configure({ apps: { inbox: { needs: ["wake", "chat"] } } });
    expect((await keep({})).status).toBe(403);
    expect((await ask("GET", "places")).status).toBe(403);
    expect((await keep({}, "stranger")).status).toBe(403);
  });

  it.each([
    ["without one of the parts", { places: [], answers: {} }, /contexts/],
    ["with a part nobody knows", { places: [], contexts: {}, answers: {}, people: [] }, /people/],
    ["with one place in two contexts", { places: [], contexts: { red: { places: at("100000000000000011") }, blue: { places: at("100000000000000011") } }, answers: {} }, /"red"/],
    ["with a place released that is in one", { places: [], contexts: { red: { places: at("100000000000000011") } }, answers: {}, released: at("100000000000000011") }, /released/],
    ["with something else than a place", { places: ["general"], contexts: {}, answers: {} }, /discord:/],
    ["with an answer nobody knows", { places: [], contexts: {}, answers: { "discord:100000000000000011": "always" } }, /mentions/],
    ["with too many places", { places: many(5000), contexts: {}, answers: { [many(1)[0]]: "never" } }, /5000/],
    ["with too many open threads", { places: [], contexts: {}, answers: {}, keepOpen: many(5001) }, /5000/],
    ["with too many contexts", { places: [], contexts: Object.fromEntries(many(1001).map((_, n) => [`c-${n}`, { places: [] }])), answers: {} }, /1000/],
  ])("is refused %s, and then nothing changes", async (_what, body, reason) => {
    await keep({ places: at(one.id) });
    expect(await ask("PUT", "places", body)).toMatchObject({ status: 400, body: { error: expect.stringMatching(reason) } });
    expect((await ask("GET", "places")).body.places).toEqual(at(one.id));
  });

  it("leaves a database that an older version of the bot can read, and takes over what that wrote", async () => {
    await keep({ places: at(one.id), keepOpen: at(one.id) });
    const { kept } = getDb().prepare("SELECT kept FROM app_places").get() as { kept: string };
    expect(Object.keys(JSON.parse(kept)).sort()).toEqual(["answers", "contexts", "places"]); // it refuses anything else
    getDb().prepare("INSERT OR REPLACE INTO app_places (app, kept, at) VALUES ('inbox', ?, 1)").run(kept);
    bot.stop();
    start();
    expect((await ask("GET", "places")).body).toMatchObject({ places: at(one.id), keepOpen: [] });
  });

  it("counts at once, and after a restart", async () => {
    expect((await ask("GET", `places/discord:${one.id}`)).status).toBe(403);
    const contexts = { red: { places: at(one.id), threadsApart: false } };
    const answer = { places: at(one.id), contexts, answers: { [`discord:${one.id}`]: "never" }, keepOpen: at(two.id), problems: [] };
    expect(await keep({ places: at(one.id, one.id), contexts: { red: { places: at(one.id) } }, answers: { [`discord:${one.id}`]: "never" }, keepOpen: at(two.id, two.id) })).toEqual({ status: 200, body: answer });
    bot.stop();
    start();
    expect((await ask("GET", "places")).body).toEqual(answer);
    expect((await ask("GET", `places/discord:${one.id}`)).body).toMatchObject({ context: "red", answers: "never", chosen: { model: null, effort: null } });
    expect((await ask("PUT", "open/mail", { place: `discord:${one.id}`, text: "There is mail.", items: [{ id: "1", text: "one" }] })).status).toBe(200);
  });

  it("adds to the places in the config, and does not write again what is the same", async () => {
    configure({ apps: { inbox: { ...KEEPS, places: at(two.id) } } });
    await keep({ places: at(one.id) });
    expect(getAppConfig().apps.inbox!.places).toEqual(at(two.id, one.id));
    getDb().exec("UPDATE app_places SET at = 1");
    await keep({ places: at(one.id) });
    expect(getDb().prepare("SELECT at FROM app_places").get()).toEqual({ at: 1 });
    await keep({});
    expect(getAppConfig().apps.inbox!.places).toEqual(at(two.id));
  });
});

describe("what is kept apart", () => {
  it("stays where it was when a list comes out short, until it moves or is released", async () => {
    await keep({ contexts: { red: { places: at(one.id) }, blue: { places: at(two.id) } } });
    const { body } = await keep({});
    expect(Object.keys(body.contexts)).toEqual(["red", "blue"]);
    expect([nameAt(one), nameAt(two), nameAt(other)]).toEqual(["red", "blue", undefined]);

    await keep({ contexts: { blue: { places: at(one.id) } } });
    expect([nameAt(one), nameAt(two)]).toEqual(["blue", "blue"]);
    expect(contextOf(spot(one))!.within.sort()).toEqual([one.id, two.id].sort());

    await keep({ released: at(one.id) });
    expect([nameAt(one), nameAt(two)]).toEqual([undefined, "blue"]);
  });

  it("sees what was just added beside it, and no longer what has moved away", async () => {
    await keep({ contexts: { red: { places: at(GUILD) } } });
    expect(contextOf(spot(one))).toMatchObject({ name: "red", except: [] });
    await keep({ contexts: { blue: { places: at(two.id) } } });
    expect(contextOf(spot(one))).toMatchObject({ name: "red", within: [GUILD], except: [two.id] });
  });

  it("keeps threads on their own while a place of that context stayed behind, whatever the list says", async () => {
    const fresh = (places: string[], more = {}) => keep({ contexts: { fresh: { places, ...more } } });
    await fresh(at(channel.id), { threadsApart: true });
    await fresh([]);
    expect(nameAt(one)).toBe(`fresh.${one.id}`);
    await fresh(at(channel.id));
    expect(nameAt(one)).toBe("fresh");
  });

  it("takes a name that JavaScript knows already", async () => {
    await keep({ contexts: { constructor: { places: at(one.id) } } });
    expect((await keep({})).status).toBe(200);
    expect(nameAt(one)).toBe("constructor");
  });

  it("is not for a category, in which nobody would get an agent", async () => {
    const category = discord.channel(ChannelType.GuildCategory);
    bot.stop();
    start();
    expect(await keep({ contexts: { red: { places: at(category.id) } } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("category") } });
    // One that the bot did not know yet when it came.
    const later = discord.channel(ChannelType.GuildCategory);
    expect((await keep({ contexts: { red: { places: at(later.id, one.id) } } })).status).toBe(200);
    bot.stop();
    start();
    expect((await keep({ contexts: { red: { places: at(one.id) } } })).body.contexts.red.places).toEqual(at(one.id));
  });

  it("is a memory for each thread where they are apart, also for those that are listed", async () => {
    await keep({ contexts: { fresh: { places: at(one.id, two.id), threadsApart: true } } });
    expect([nameAt(one), nameAt(two)]).toEqual([`fresh.${one.id}`, `fresh.${two.id}`]);
  });

  it("goes by the config where that has the same place, which the answer says, and the rest counts", async () => {
    configure({ contexts: { own: { places: at(one.id) } } });
    const { status, body } = await keep({ contexts: { red: { places: at(one.id, two.id) } } });
    expect([status, body.problems]).toEqual([200, [{ place: `discord:${one.id}`, context: "red", reason: expect.stringContaining('"own"') }]]);
    expect([nameAt(one), nameAt(two)]).toEqual(["own", "red"]);
    // Whoever is in "red" must not read what is in "own".
    expect(contextOf(spot(two))).toEqual({ name: "red", within: [two.id], except: [one.id] });
    configure();
    expect([nameAt(one), (await ask("GET", "places")).body.problems]).toEqual(["red", []]);
  });

  it("is one context with that of the config when the name is the same", async () => {
    configure({ contexts: { red: { places: at(one.id), threadsApart: true }, blue: { places: at(other.id) } } });
    const { body } = await keep({ contexts: { red: { places: at(one.id) }, blue: { places: at(two.id) } } });
    expect(body.problems).toEqual([]);
    expect(nameAt(one)).toBe(`red.${one.id}`);
    expect(contextOf(spot(two))).toEqual({ name: "blue", within: [other.id, two.id], except: [one.id] });
    await keep({ contexts: { red: { places: at(one.id) }, blue: { places: at(two.id), threadsApart: true } } });
    expect(nameAt(other)).toBe(`blue.${other.id}`);
  });

  it("is not shared between two apps: neither a place nor a name", async () => {
    configure({ apps: { inbox: KEEPS, shop: KEEPS } });
    await keep({ contexts: { red: { places: at(one.id) } } });
    for (const contexts of [{ red: { places: at(two.id) } }, { blue: { places: at(two.id, one.id) } }]) {
      expect(await keep({ places: at(two.id), contexts }, "shop")).toMatchObject({ status: 409, body: { error: expect.stringContaining('"inbox"') } });
    }
    expect([nameAt(one), nameAt(two), getAppConfig().apps.shop!.places]).toEqual(["red", undefined, []]);
  });

  it("outlives the app's entry, while its places do not", async () => {
    await keep({ places: at(one.id), contexts: { red: { places: at(one.id) } }, answers: { [`discord:${two.id}`]: "never" } });
    configure({ apps: { inbox: { needs: ["chat"] }, shop: KEEPS } });
    expect(getAppConfig().apps.inbox!.places).toEqual([]);
    expect([nameAt(one), answersIn({ id: two.id })?.rule]).toEqual(["red", "never"]);
    expect(await keep({ contexts: { red: { places: at(one.id) } } }, "shop")).toMatchObject({ status: 409, body: { error: expect.stringContaining("DELETE /places/inbox") } });

    expect(Object.keys(allKept())).toEqual(["inbox"]);
    expect([forgetPlaces("inbox"), forgetPlaces("inbox")]).toEqual([true, false]);
    expect([nameAt(one), answersIn({ id: two.id })]).toEqual([undefined, undefined]);
  });

  it("gives nobody an agent while it cannot be read, until the app says it again", async () => {
    await keep({ contexts: { red: { places: at(one.id, two.id) } } });
    getDb().exec(`UPDATE app_places SET kept = replace(kept, '"threadsApart"', '"colour":"red","threadsApart"')`);
    bot.stop();
    start();
    expect(() => needKnownProfiles()).toThrow(/the app "inbox" keeps apart.*DELETE \/places\/inbox/);
    expect(answersIn({ id: other.id, guildId: GUILD })).toEqual({ rule: "mentions" });
    expect(allKept()).toMatchObject({ inbox: { unreadable: true, contexts: { red: { places: at(one.id, two.id) } } } });
    await keep({ contexts: { red: { places: at(one.id) } } });
    expect(() => needKnownProfiles()).not.toThrow();
    expect([nameAt(one), nameAt(two)]).toEqual(["red", "red"]); // what could still be read of it counts as said
    getDb().exec("UPDATE app_places SET kept = '{'");
    bot.stop();
    start();
    await keep({});
    expect(() => needKnownProfiles()).not.toThrow();
  });

  it("takes along what an agent wrote down while its thread was on its own", () => {
    const contexts = join(DATA_DIR, "memory", "contexts");
    mkdirSync(join(contexts, `fresh.${one.id}`), { recursive: true });
    mkdirSync(join(contexts, "red"), { recursive: true });
    writeFileSync(join(contexts, `fresh.${one.id}`, "wishes.md"), "blue, not green");
    writeFileSync(join(contexts, "red", "wishes.md"), "of another thread");
    writeFileSync(join(contexts, "stray.md"), "not a folder");
    const context = (name: string) => ({ name, within: [], except: [] });
    bringMemoryAlong([one.id], context(`fresh.${one.id}`));
    bringMemoryAlong([two.id], context("red"));
    bringMemoryAlong([one.id], undefined);
    expect(readdirSync(join(contexts, "red"))).toEqual(["wishes.md"]);

    for (const text of ["blue, not green", "and by Friday"]) {
      mkdirSync(join(contexts, `fresh.${one.id}`), { recursive: true });
      writeFileSync(join(contexts, `fresh.${one.id}`, "wishes.md"), text);
      bringMemoryAlong([two.id, one.id], context("red")); // `two` came out of `one`
    }
    expect(existsSync(join(contexts, `fresh.${one.id}`))).toBe(false);
    const read = (name: string) => readFileSync(join(contexts, "red", name), "utf8");
    expect([read("wishes.md"), read(`wishes-${one.id}.md`), read(`wishes-${one.id}-2.md`)]).toEqual(["of another thread", "blue, not green", "and by Friday"]);

    // From then on it is theirs, whatever becomes of the thread.
    bringMemoryAlong([one.id], context("blue"));
    expect(readdirSync(join(contexts, "red"))).toHaveLength(3);
  });
});

describe("whom the bot answers there by itself", () => {
  const answered = (where: FakeChannel, content: string): boolean => isForBot(where.write(OPERATOR, content) as never);
  const TAG = `<@${BOT}> `;
  beforeEach(() => setMessageClient(discord.client as never));

  it("nobody, or who mentions it, also in threads that it opened and in DMs", async () => {
    const dm = discord.dm(OPERATOR);
    const opened = discord.channel(ChannelType.PublicThread, { parentId: channel.id, ownerId: BOT });
    for (const where of [one, opened, dm]) expect(answered(where, "hello")).toBe(true);
    await keep({ answers: { [`discord:${one.id}`]: "never", [`discord:${opened.id}`]: "mentions", [`discord:${dm.id}`]: "mentions" } });
    for (const where of [one, opened, dm]) expect(answered(where, "hello")).toBe(false);
    expect([one, opened, dm].map((where) => answered(where, `${TAG}hello`))).toEqual([false, true, true]);
    expect(answered(two, "hello")).toBe(true);
  });

  it("the strictest counts, of the thread, its channel, its server and the config", async () => {
    await keep({ answers: { [`discord:${GUILD}`]: "mentions", [`discord:${one.id}`]: "never" } });
    expect([one, two].map((where) => answered(where, `${TAG}hello`))).toEqual([false, true]);
    expect(answered(two, "hello")).toBe(false);
    await keep({ answers: { [`discord:${channel.id}`]: "never", [`discord:${one.id}`]: "mentions" } });
    expect(answered(one, `${TAG}hello`)).toBe(false);
    configure({ discord: { mentionOnlyGuildIds: [GUILD] } });
    await keep({});
    expect([answered(one, "hello"), answered(one, `${TAG}hello`)]).toEqual([false, true]);
  });

  it("does not keep the app from waking there, but others", async () => {
    configure({ apps: { inbox: KEEPS, shop: { ...KEEPS, places: at(channel.id) } } });
    await keep({ places: at(channel.id), answers: { [`discord:${channel.id}`]: "never" } });
    const list = { place: `discord:${one.id}`, text: "There is mail.", items: [{ id: "1", text: "one" }] };
    expect((await ask("PUT", "open/mail", list)).status).toBe(200);
    expect(await ask("PUT", "open/mail", list, "shop")).toMatchObject({ status: 403, body: { error: expect.stringContaining("answers nobody") } });
  });
});

describe("what happens in a place that is new", () => {
  it("reaches the app that is already waiting for it", async () => {
    const { cursor } = (await ask("GET", "events")).body;
    const waiting = bot.routes.handle({ method: "GET", path: ["events"], query: new URLSearchParams({ after: cursor, wait: "5" }), app: "inbox", body: async () => ({}) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await keep({ places: at(one.id) });
    one.write(OPERATOR, "hello");
    expect(((await waiting).body as { events: any[] }).events.map(({ message }) => message.text)).toEqual(["hello"]);
  });

  it("can be read with the need to keep places alone", async () => {
    configure({ apps: { inbox: { needs: ["places"] } } });
    await keep({ places: at(one.id) });
    expect(await ask("GET", `places/discord:${one.id}`)).toMatchObject({ status: 200, body: { kind: "thread", context: null, answers: null } });
    expect((await ask("GET", `places/discord:${one.id}/messages`)).status).toBe(403);
  });
});

describe("who answers in one of its places", () => {
  const set = (body: object, where = one) => ask("PUT", `places/discord:${where.id}/model`, body);
  beforeEach(async () => void (await keep({ places: at(one.id, channel.id) })));

  it("is set as a person sets it, and one thing at a time", async () => {
    expect(await set({ model: "claude-opus-5-5", effort: "high" })).toEqual({ status: 200, body: { model: "claude-opus-5-5", effort: "high", state: "next" } });
    expect(getChannelConfig(one.id)).toMatchObject({ parentId: channel.id, settings: { threadModel: "claude-opus-5-5", localModel: false, effort: "high" } });
    expect((await ask("GET", `places/discord:${one.id}`)).body.chosen).toEqual({ model: "claude-opus-5-5", effort: "high" });
    agent.outcome = "later";
    expect((await set({ model: "claude-sonnet-5-5" })).body).toEqual({ model: "claude-sonnet-5-5", effort: "high", state: "later" });
    expect((await set({ effort: "default" })).body).toEqual({ model: "claude-sonnet-5-5", effort: null, state: "next" });
    expect((await set({ effort: "default" })).body.state).toBe("same");
    expect(agent.retuned).toBe(2);
    await keep({ places: at(one.id, two.id) });
    await set({ effort: "low" }, two);
    expect(getChannelConfig(two.id)).toMatchObject({ parentId: channel.id, settings: { effort: "low" } });
    expect((await set({ model: "default" })).body.model).toBeNull();
  });

  it("can be a model server", async () => {
    configure({ modelServers: { work: { baseUrl: "http://localhost:9", model: "m", contextTokens: 200_000, description: "d" } } });
    expect((await set({ model: "work" })).body).toEqual({ model: "work", effort: null, state: "next" });
    expect(getChannelConfig(one.id)?.settings).toMatchObject({ localModel: "work" });
  });

  it("can be one that no list could confirm, because it was tried out", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("no network")));
    expect((await set({ model: "claude-next-9" })).body).toMatchObject({ model: "claude-next-9" });
    vi.unstubAllGlobals();
  });

  it("stays when the agent refuses it, the effort too", async () => {
    setChannelConfig(one.id, { settings: { threadModel: "claude-opus-5-5", localModel: false } });
    agent.refuses = true;
    expect(await set({ model: "claude-sonnet-5-5", effort: "low" })).toMatchObject({ status: 502, body: { error: expect.stringMatching(/^Nothing changed.*no such model/) } });
    expect((await ask("GET", `places/discord:${one.id}`)).body.chosen).toEqual({ model: "claude-opus-5-5", effort: null });
  });

  it("stays when it does not pass the test, and the app hears whether that can change by itself", async () => {
    for (const [canPass, status] of [[true, 503], [false, 502]] as const) {
      agent.failure = { label: "**sonnet**", reason: "529 overloaded", canPass };
      expect(await set({ model: "claude-sonnet-5-5", effort: "low" })).toMatchObject({ status, body: { error: expect.stringMatching(/^Nothing changed: sonnet did not pass.*529/) } });
    }
    expect((await ask("GET", `places/discord:${one.id}`)).body.chosen).toEqual({ model: null, effort: null });
  });

  it.each([
    ["a model of an agent that is not set up", 400, { model: "codex/default" }, () => one],
    ["nothing", 400, {}, () => one],
    ["an effort nobody knows", 400, { effort: "huge" }, () => one],
    ["a channel", 400, { model: "default" }, () => channel],
    ["a place that is not its own", 403, { model: "default" }, () => discord.channel(ChannelType.PublicThread, { parentId: discord.channel(ChannelType.GuildText).id })],
    ["a place that is gone", 404, { model: "default" }, () => ({ id: "100000000000000077" }) as FakeChannel],
  ])("is not set for %s (%i)", async (_what, status, body, where) => {
    expect(await set(body, where())).toMatchObject({ status, body: { error: expect.any(String) } });
  });

  it("is not for the app to say where a profile or the guests' thread says it", async () => {
    writeFileSync(join(DATA_DIR, "desk.md"), "You are the desk.");
    configure({ profiles: { desk: { instructions: "desk.md", shell: "none", places: at(one.id) } } });
    expect((await set({ model: "default" })).status).toBe(409);
    configure({ discord: { guestThreads: [{ threadId: one.id, promptFile: "desk.md" }] } });
    expect((await set({ model: "default" })).status).toBe(403);
  });
});
