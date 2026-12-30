// Apps that wake agents: the requests, the clock, Discord's answers and the commands.
// The sessions are stand-ins here. With the real CLI: wake-end-to-end.test.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDiscord, GUILD, refused, type FakeChannel } from "../helpers/fake-discord.js";

const { agent } = vi.hoisted(() => ({ agent: { busy: new Set<string>(), asked: [] as { id: string; text: string; userName: string }[] } }));
vi.mock("../../src/sdk/unasked-turn.js", () => ({
  submitUnasked: (target: { id: string }, work: { text: string; userName: string }) => {
    agent.asked.push({ id: target.id, text: work.text, userName: work.userName });
    agent.busy.add(target.id);
  },
}));
vi.mock("../../src/sdk/index.js", () => ({ isSdkSessionBusy: (id: string) => agent.busy.has(id) }));

const { getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { threadEvents } = await import("../../src/shared/thread-events.js");
const { WakeService } = await import("../../src/interface/wake-service.js");
const { AppRoutes } = await import("../../src/interface/routes.js");
const { getList, pruneOpenLists, saveList } = await import("../../src/interface/store.js");
const wakes = await import("../../src/bot/wakes.js");

vi.stubEnv("DISCORDCLAW_CONFIG", join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS", "MENTION_ONLY_GUILD_IDS"]) vi.stubEnv(name, "");

const OPERATOR = "100000000000000001";
const MENTION_ONLY = "100000000000000022";
const MIN = 60_000, HOUR = 60 * MIN;

let discord: FakeDiscord;
let channel: FakeChannel;
let thread: FakeChannel;
let service: InstanceType<typeof WakeService>;
let routes: InstanceType<typeof AppRoutes>;

let version = 0;
function configure(apps: object, more: object = {}): void {
  const path = join(DATA_DIR, "config.json");
  // Another size each time: the file is read again when its time or its size has changed.
  writeFileSync(path, JSON.stringify({ discord: { operatorUserId: OPERATOR, mentionOnlyGuildIds: [MENTION_ONLY], ...more }, apps }) + " ".repeat(++version));
  resetAppConfigCache();
}
const allow = (...places: string[]) => configure({ ci: { needs: ["wake"], places: places.map((id) => `discord:${id}`) } });

function start(): void {
  service = new WakeService(discord.connect());
  routes = new AppRoutes(discord.client, { wakes: service } as ConstructorParameters<typeof AppRoutes>[1]);
  wakes.setWakeService(service);
  service.start();
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) });
  initDb();
  for (const table of ["open_lists", "config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
  agent.busy.clear();
  agent.asked = [];
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  thread = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
  allow(channel.id);
  start();
});
afterEach(() => {
  service.stop();
  wakes.setWakeService(undefined);
  vi.useRealTimers();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const request = (method: string, path: string, body?: unknown, app: string | undefined = "ci") =>
  routes.handle({ method, path: path.split("/"), app, body: async () => body }) as Promise<{ status: number; body: any }>;
const list = (ids: string[], over: object = {}) => ({
  place: `discord:${thread.id}`, text: "Builds are red.", items: ids.map((id) => ({ id, text: `${id} failed` })), ...over,
});
/** The app sends what is open. */
async function send(ids: string[], over: object = {}, name = "red") {
  const reply = await request("PUT", `open/${name}`, list(ids, over));
  await pass(0);
  return reply;
}
async function turnEnds(how: "done" | "error" | "person" | "limit" = "done", id = thread.id): Promise<void> {
  agent.busy.delete(id);
  threadEvents.emit("ended", { channelId: id, how });
  await pass(0);
}
const states = async (name = "red") =>
  Object.fromEntries((await request("GET", `open/${name}`)).body.items.map((item: { id: string; state: string }) => [item.id, item.state]));
const notices = () => thread.said.filter((line) => line.includes(`<@${OPERATOR}>`));

describe("a request", () => {
  it("wakes the agent once, says so in the thread, and answers with what is open", async () => {
    const reply = await send(["a", "b"]);
    expect(reply).toMatchObject({
      status: 200,
      body: { name: "red", place: `discord:${thread.id}`, againAfter: "10m", gather: "1m", tries: 3, paused: false, items: [{ id: "a", state: "waiting", since: "2030-01-01T00:00:00.000Z", wokenAt: null }, { id: "b" }] },
    });
    expect(agent.asked).toEqual([{ id: thread.id, userName: "app ci", text: expect.stringMatching(/^Builds are red\.\n\nOpen now:\n- a: a failed \(new\)\n- b: b failed \(new\)\n\nThis comes from a program/) }]);
    expect(thread.said).toEqual(["-# 🔔 ci · 2 open items"]);

    await send(["a", "b"]);
    await turnEnds();
    await send(["a", "b"]);
    expect(agent.asked).toHaveLength(1);
    expect(await states()).toEqual({ a: "woken", b: "woken" });
    expect((await request("GET", "open")).body.lists).toHaveLength(1);
  });

  it("hears of the next item right away when the app gathers for a moment only", async () => {
    await send(["a"], { gather: "2s" });
    await pass(1_000);
    expect((await send(["a", "b"], { gather: "2s" })).body.gather).toBe("2s");
    expect(agent.asked).toHaveLength(1);
    await pass(1_500);
    expect(agent.asked).toHaveLength(2);
    expect((await send(["a", "b"], { gather: "0s" })).body.gather).toBe("0s");
  });

  it("closes everything with an empty list", async () => {
    await send(["a"]);
    await turnEnds();
    expect((await send([])).body.items).toEqual([]);
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(1);
    expect(notices()).toEqual([]);
  });

  it.each([
    ["without an app", 400, "", undefined],
    ["from an app that is not in the config", 403, "stranger", undefined],
    ["from an app without the need", 403, "idle", undefined],
    ["about a place that is not listed", 403, "ci", "elsewhere"],
    ["about a plain channel", 400, "ci", "channel"],
    ["about a place that does not exist", 404, "ci", "gone"],
  ])("%s is refused with %i", async (_what, status, app, where) => {
    const elsewhere = discord.channel(ChannelType.PublicThread, { parentId: discord.channel(ChannelType.GuildText).id });
    configure({ ci: { needs: ["wake"], places: [`discord:${channel.id}`] }, idle: { needs: ["chat"], places: [`discord:${channel.id}`] } });
    const place = { elsewhere: elsewhere.id, channel: channel.id, gone: "100000000000000099" }[where ?? ""] ?? thread.id;
    const reply = await request("PUT", "open/red", list(["a"], { place: `discord:${place}` }), app);
    expect(reply).toMatchObject({ status, body: { error: expect.any(String) } });
    expect((await request("GET", "open")).body.lists).toEqual([]);
  });

  it.each([
    ["too many items", { items: Array.from({ length: 101 }, (_, i) => ({ id: `${i}`, text: "x" })) }],
    ["the same id twice", { items: [{ id: "a", text: "x" }, { id: "a", text: "y" }] }],
    ["an item of two lines", { items: [{ id: "a", text: "x\n- b: more" }] }],
    ["a long item", { items: [{ id: "a", text: "x".repeat(501) }] }],
    ["a long text", { text: "x".repeat(4001) }],
    ["no time", { againAfter: "soon" }],
    ["a wait that is too short", { againAfter: "5s" }],
    ["a time to gather that is too long", { gather: "2h" }],
    ["a time to gather without a unit", { gather: "5" }],
    ["an unknown field", { again_after: "5m" }],
    ["another service", { place: "slack:1" }],
  ])("with %s is refused with the reason", async (_what, over) => {
    expect(await request("PUT", "open/red", list(["a"], over))).toMatchObject({ status: 400, body: { error: expect.any(String) } });
  });

  it("is refused for the 51st list, and for a name that is no name", async () => {
    for (let i = 0; i < 50; i++) expect((await request("PUT", `open/l${i}`, list(["a"]))).status).toBe(200);
    expect((await request("PUT", "open/more", list(["a"]))).status).toBe(400);
    expect((await request("PUT", "open/l3", list(["a", "b"]))).status).toBe(200);
    expect((await request("PUT", "open/a b", list(["a"]))).status).toBe(400);
    expect((await request("GET", "open/none")).status).toBe(404);
    expect((await request("DELETE", "open/l3")).status).toBe(404);
    expect((await request("GET", "chat")).status).toBe(404);
  });

  it("always refuses a guest thread, and the quiet places unless they are listed themselves", async () => {
    const reasons = async () => {
      const { status, body } = await send(["a"]);
      return status === 200 ? "stored" : `${status} ${body.error}`;
    };
    const guests = { guestThreads: [{ threadId: thread.id, userIds: [], promptFile: "p.md" }] };
    configure({ ci: { needs: ["wake"], places: [`discord:${thread.id}`] } }, guests);
    expect(await reasons()).toMatch(/^403 .*guests/);

    allow(channel.id);
    setChannelConfig(channel.id, { enabled: false });
    expect(await reasons()).toMatch(/^403 .*switched off/);
    allow(thread.id);
    expect(await reasons()).toBe("stored");

    const quiet = discord.channel(ChannelType.GuildText, { guildId: MENTION_ONLY });
    thread = discord.channel(ChannelType.PublicThread, { parentId: quiet.id, guildId: MENTION_ONLY });
    allow(MENTION_ONLY);
    expect(await reasons()).toMatch(/^403 .*mentions/);
    allow(thread.id);
    expect(await reasons()).toBe("stored");
  });

  it("is let in by a server, a channel, a thread or a DM", async () => {
    for (const place of [GUILD, channel.id, thread.id]) {
      allow(place);
      expect((await send(["a"])).status).toBe(200);
    }
    thread = discord.dm(OPERATOR);
    allow(thread.id);
    expect((await send(["b"])).status).toBe(200);
    expect(agent.asked.at(-1)!.id).toBe(thread.id);
  });

  it("asks Discord about a place once, and keeps the newer of two that overtake each other", async () => {
    await send(["a"]);
    let calls = 0;
    discord.beforeChannel = async () => void (calls += 1);
    await send(["a"]);
    expect(calls).toBe(0);

    let answer = () => {};
    discord.beforeChannel = () => new Promise((resolve) => (answer = resolve));
    const older = request("PUT", "open/red", list(["a", "b"]));
    await pass(0);
    expect((await request("PUT", "open/red", list(["a"]))).status).toBe(200);
    answer();
    expect((await older).body.items).toHaveLength(1);
  });
});

describe("what stays open", () => {
  it("is asked for again after the wait, not while the agent works, then the operator is told once", async () => {
    await send(["a"], { againAfter: "10m" });
    await pass(3 * HOUR);
    expect(agent.asked).toHaveLength(1);
    await turnEnds();
    for (const wake of [2, 3]) {
      await pass(9 * MIN);
      expect(agent.asked).toHaveLength(wake - 1);
      await pass(MIN);
      expect(agent.asked).toHaveLength(wake);
      expect(agent.asked.at(-1)!.text).toMatch(/- a: a failed \(open for .*, you were told before\)/);
      await turnEnds();
    }
    await pass(9 * MIN);
    expect(notices()).toEqual([]);
    await pass(2 * MIN);
    expect(notices()).toEqual([expect.stringMatching(/\*\*ci\*\*: 1 open item after 3 wakes, so I stopped asking.*\n- `a` a failed/)]);
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(3);
    expect(notices()).toHaveLength(1);

    await send(["a", "b"]);
    expect(agent.asked.at(-1)!.text).toMatch(/- a: .*told before\)\n- b: b failed \(new\)/);
    expect(await states()).toEqual({ a: "woken", b: "woken" });
  });

  it("waits a minute with what comes right after a wake, and then joins the running turn", async () => {
    await send(["a"]);
    await pass(10_000);
    await send(["a", "b"]);
    await pass(20_000);
    await send(["a", "b", "c"]);
    expect(agent.asked).toHaveLength(1);
    await pass(30_000);
    expect(agent.asked).toHaveLength(2);
    expect(agent.asked[1].text).toMatch(/- b: b failed \(new\)\n- c: c failed \(new\)/);
  });

  it("is not lost while every request fails: slower tries, one notice, and none of them counts", async () => {
    await send(["a"]);
    for (const pause of [1, 2, 4, 8]) {
      await turnEnds("error");
      await pass(pause * MIN - 1000);
      agent.asked = [];
      await pass(1000);
      expect(agent.asked).toHaveLength(1);
    }
    expect(notices()).toEqual([expect.stringMatching(/3 turns in a row ended in an error.*next in 4 min/)]);
    await turnEnds();
    expect(getList({ app: "ci", name: "red" })).toMatchObject({ tries: 1, errors: 0 });
  });

  it("is given up after a day of that, also when something new came, and says so once", async () => {
    await send(["a"]);
    for (let i = 0; i < 52; i++) {
      await turnEnds("error");
      if (i === 50) await send(["a", "b"]);
      await pass(30 * MIN);
    }
    expect(await states()).toEqual({ a: "given_up", b: "given_up" });
    await pass(3 * HOUR);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toContain("every try of the last day ended in an error");
  });

  it("wakes at most every ten minutes above the rate, and says so once", async () => {
    configure({ ci: { needs: ["wake"], places: [`discord:${channel.id}`], wakesPerHour: 3 } });
    const ids = ["i0"];
    const wokenAt: number[] = [];
    for (let minute = 0; minute < 40; minute++) {
      const before = agent.asked.length;
      ids.push(`i${minute + 1}`);
      await send(ids);
      if (agent.asked.length > before) {
        wokenAt.push(minute);
        await turnEnds();
      }
      await pass(MIN);
      if (agent.busy.size > 0) {
        wokenAt.push(minute + 1);
        await turnEnds();
      }
    }
    expect(wokenAt.slice(0, 5)).toEqual([0, 1, 2, 12, 22]);
    expect(notices()).toEqual([expect.stringContaining("used up its wakes for this hour")]);
    expect((await request("GET", "open/red")).body.items).toHaveLength(41);
  });
});

describe("many at once", () => {
  /** Every turn takes ten seconds, for so many hours, with this at the start of each minute. */
  async function work(hours: number, each: (minute: number) => Promise<unknown>): Promise<void> {
    for (let minute = 0; minute < hours * 60; minute++) {
      await each(minute);
      await pass(10_000);
      for (const id of [...agent.busy]) await turnEnds("done", id);
      await pass(50_000);
    }
  }

  it("says once that an app is above its rate, for as long as it is", async () => {
    await work(6, (minute) => send([`i${minute}`]));
    expect(notices()).toHaveLength(1);
    expect(agent.asked.length).toBeGreaterThan(6 * 6);
  });

  it("lets a quiet list of the same app have its turn", async () => {
    configure({ ci: { needs: ["wake"], places: [`discord:${channel.id}`], wakesPerHour: 6 } });
    await work(3, async (minute) => {
      if (minute % 8 === 0) await send([`i${minute}`], {}, "busy");
      if (minute === 90) await send(["alarm"], {}, "quiet");
    });
    expect(agent.asked.some(({ text }) => text.includes("alarm"))).toBe(true);
  });

  it("does not let lists that may not wake any more keep the others waiting, or ask Discord about them", async () => {
    const closed = discord.channel(ChannelType.GuildText);
    allow(channel.id, closed.id);
    for (let i = 0; i < 45; i++) {
      const place = discord.channel(ChannelType.PublicThread, { parentId: closed.id });
      await request("PUT", `open/l${i}`, list(["a"], { place: `discord:${place.id}` }));
    }
    await pass(2 * MIN);
    for (const id of [...agent.busy]) await turnEnds("done", id);
    allow(channel.id);
    agent.asked = [];
    let calls = 0;
    discord.beforeChannel = async () => void (calls += 1);
    await pass(HOUR);
    await send(["z"], {}, "zz");
    await pass(MIN);
    expect(agent.asked.map(({ id }) => id)).toEqual([thread.id]);
    expect(calls).toBe(2);
  });
});

describe("a person", () => {
  const goOn = (values?: string[], action = "goon") => {
    const update = vi.fn(async (_view: { content: string }) => {});
    return wakes
      .handleWakesClick({ customId: `wakes:${action}`, values, isStringSelectMenu: () => values !== undefined, user: { id: OPERATOR }, channelId: thread.id, update } as never)
      .then(async () => {
        await pass(0);
        return update.mock.calls[0][0].content;
      });
  };

  it.each([["in the thread", () => thread.id], ["in its channel", () => channel.id]])(
    "who stops the agent %s holds what is open, until Go on", async (_where, where) => {
      await send(["a"]);
      await send(["a", "b"]);
      expect(wakes.holdWakes(where())).toContain("2 open items from apps on hold");
      await turnEnds("person");
      await pass(9 * HOUR);
      expect(agent.asked).toHaveLength(1);
      expect(await states()).toEqual({ a: "held", b: "held" });

      await send(["a", "b", "c"]);
      expect(agent.asked).toHaveLength(2);
      expect(agent.asked[1].text).toMatch(/- c: c failed \(new\)\n- a: .*held by a person: leave it alone\)/);
      await turnEnds();
      await pass(2 * MIN);
      const shown = await goOn(["ci/red"]);
      expect(shown).toContain("`a` a failed · ⏳ in the next wake");
      expect(agent.asked).toHaveLength(3);
      // It was told about this one before somebody stopped it.
      expect(agent.asked[2].text).toMatch(/- a: a failed \(open for .*, you were told before\)\n- b: b failed \(new\)/);
    });

  it("holds nothing with the time limit, and nothing where there is nothing", async () => {
    await send(["a"]);
    await turnEnds("limit");
    expect(await states()).toEqual({ a: "woken" });
    expect(wakes.holdWakes(discord.channel(ChannelType.GuildText).id)).toBe("");
  });

  it("can pause one list", async () => {
    expect(await goOn(["ci/red"], "pause")).toBe("No app has anything open.");
    await send(["a"]);
    await turnEnds();
    expect(await goOn(["ci/red"], "pause")).toContain("⏸️ paused");
    expect((await send(["a", "b"])).body.paused).toBe(true);
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(1);
    await goOn(["ci/red"]);
    expect(agent.asked).toHaveLength(2);
  });

  it("stops all apps, also for lists that come later, until Go on", async () => {
    await send(["a"]);
    await turnEnds();
    expect(wakes.stopWakes()).toContain("Apps wake no agent any more");
    await send(["a", "b"]);
    await send(["x"], {}, "new");
    service.stop();
    start();
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(1);
    expect(wakes.wakesView(thread.id).content).toContain("Somebody used `/stopall`");
    await goOn(undefined, "all");
    expect(agent.asked).toHaveLength(3);
  });

  it("holds what was given up too, and says how much", async () => {
    await send(["a"], { tries: 1 });
    await turnEnds();
    await pass(11 * MIN);
    expect(await states()).toEqual({ a: "given_up" });
    expect(wakes.holdWakes(thread.id)).toContain("1 open item from apps on hold");
    await send(["a", "b"]);
    expect(await states()).toEqual({ a: "held", b: "woken" });
  });

  it("who stops an agent before the bot is fully there, or while Discord does not answer, is heard", async () => {
    thread.problem = Object.assign(new Error("no network"), { code: "ENOTFOUND" });
    await send(["a"]);
    service.stop();
    service = new WakeService(discord.client);
    wakes.setWakeService(service); // as src/index.ts does before it connects
    expect(wakes.holdWakes(channel.id)).toContain("1 open item from apps on hold");
    thread.problem = undefined;
    service.start();
    await pass(HOUR);
    expect(agent.asked).toEqual([]);
  });

  it("is not kept from stopping an agent by a database that takes no writes", async () => {
    await send(["a"]);
    getDb().pragma("query_only = ON");
    try {
      expect(wakes.holdWakes(thread.id)).toContain("could not keep");
      expect(wakes.stopWakes()).toContain("could not keep");
      expect(wakes.holdItems(thread.id)).toBeUndefined();
    } finally {
      getDb().pragma("query_only = OFF");
    }
  });

  it("who uses /stopall without any apps hears nothing about them", () => {
    configure({});
    expect(wakes.stopWakes()).toBe("");
  });

  it("sees many lists in what one message can hold", async () => {
    for (let i = 0; i < 40; i++) await request("PUT", `open/list-${i}`, list(["a", "b", "c", "d", "e", "f"], { text: "x".repeat(4000) }));
    const view = wakes.wakesView(thread.id);
    expect(view.content.length).toBeLessThanOrEqual(2000);
    expect(view.content).toMatch(/and \d+ more$/);
    expect(view.components.every((row) => row.components.every((part) => !("options" in part) || part.options.length <= 25))).toBe(true);
  });
});

describe("when something is missing", () => {
  it("waits for Discord, and loses nothing", async () => {
    thread.problem = Object.assign(new Error("no network"), { code: "ENOTFOUND" });
    expect(await send(["a"])).toMatchObject({ status: 200, body: { items: [{ state: "waiting" }] } });
    await pass(5 * MIN);
    expect(agent.asked).toEqual([]);
    thread.problem = undefined;
    await pass(MIN);
    expect(agent.asked).toHaveLength(1);
  });

  it("looks at the place again before a wake that Discord could not say anything about", async () => {
    allow(discord.channel(ChannelType.GuildText).id);
    thread.problem = Object.assign(new Error("no network"), { code: "ENOTFOUND" });
    expect((await send(["a"])).status).toBe(200);
    thread.problem = undefined;
    await pass(9 * MIN);
    expect(agent.asked).toEqual([]);
    expect(getList({ app: "ci", name: "red" })!.items[0].state).toBe("waiting");
  });

  it("gives up on a thread that is deleted, and still takes an empty list for it", async () => {
    await send(["a"]);
    await turnEnds();
    discord.channels.delete(thread.id);
    await pass(11 * MIN);
    expect(await states()).toEqual({ a: "given_up" });
    const errors = getDb().prepare("SELECT message FROM error_log WHERE category = 'apps'").all() as { message: string }[];
    expect(errors.at(-1)!.message).toContain('the place of its list "red" is gone');
    expect((await send(["a", "b"])).status).toBe(404);
    expect((await send([])).status).toBe(200);
  });

  it("wakes nobody for an app that is taken out of the config, and goes on when it is back", async () => {
    await send(["a"]);
    await turnEnds();
    configure({});
    await pass(HOUR);
    expect(agent.asked).toHaveLength(1);
    expect((await send(["a", "b"])).status).toBe(403);
    allow(channel.id);
    await pass(MIN);
    expect(agent.asked).toHaveLength(2);
    configure({});
    expect(await send([])).toMatchObject({ status: 200, body: { items: [] } });
  });

  it("leaves work from weeks ago alone when an app comes back, until it sends its list", async () => {
    await send(["a"]);
    await turnEnds();
    configure({});
    await pass(3 * 24 * HOUR);
    allow(channel.id);
    await pass(HOUR);
    expect(agent.asked).toHaveLength(1);
    await send(["a"]);
    expect(agent.asked).toHaveLength(2);
  });

  it("does not wake an agent for what was closed or held while Discord took its time", async () => {
    let answer = () => {};
    await send(["a"]);
    await turnEnds();
    discord.beforeChannel = () => new Promise((resolve) => (answer = resolve));
    await pass(10 * MIN);
    service.hold(thread.id);
    answer();
    await pass(0);
    expect(agent.asked).toHaveLength(1);
  });

  it("goes on when the operator cannot be told", async () => {
    await send(["a"], { tries: 1 });
    await turnEnds();
    thread.send = async () => Promise.reject(refused(403, 50013));
    await pass(11 * MIN);
    expect(await states()).toEqual({ a: "given_up" });
  });
});

describe("a restart", () => {
  const restart = () => {
    service.stop();
    agent.busy.clear();
    start();
    return pass(0);
  };

  it("asks again at once for what was cut off, and gives up after two", async () => {
    await send(["a"]);
    for (const wake of [2, 3]) {
      await restart();
      expect(agent.asked).toHaveLength(wake);
      expect(agent.asked.at(-1)!.text).toContain("You were woken for this before a restart.");
    }
    // It goes down again before it can say so.
    thread.problem = Object.assign(new Error("no network"), { code: "ENOTFOUND" });
    await restart();
    expect(notices()).toEqual([]);
    thread.problem = undefined;
    await restart();
    expect(agent.asked).toHaveLength(3);
    expect(notices()).toEqual([expect.stringMatching(/the bot went down each time.*\n- `a` a failed/)]);
    expect(await states()).toEqual({ a: "given_up" });
  });

  it("changes nothing for an agent that was idle, and for what is held", async () => {
    await send(["a"]);
    await turnEnds();
    await restart();
    expect(agent.asked).toHaveLength(1);
    await pass(10 * MIN);
    expect(agent.asked).toHaveLength(2);
    expect(agent.asked[1].text).not.toContain("restart");
    service.hold(thread.id);
    await restart();
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(2);
  });

  it("begins a few at a time, and leaves lists alone that nobody has sent for a day", async () => {
    for (let i = 0; i < 8; i++) {
      const place = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
      await request("PUT", `open/l${i}`, list(["a"], { place: `discord:${place.id}` }));
    }
    await pass(30_000);
    agent.asked = [];
    await restart();
    expect(agent.asked).toHaveLength(3);
    await pass(5_000);
    expect(agent.asked).toHaveLength(6);
    await pass(5_000);
    expect(agent.asked).toHaveLength(8);

    service.stop();
    vi.setSystemTime(Date.now() + 25 * HOUR);
    agent.asked = [];
    await restart();
    await pass(HOUR);
    expect(agent.asked).toEqual([]);
  });

  it("forgets lists that were empty for a month, but not one that is paused", () => {
    const empty = { app: "ci", placeId: thread.id, text: "", againAfterMs: 1, maxTries: 1, items: [], tries: 0, errors: 0, paused: false, asleep: false, wasCutOff: false, lastWakeAt: null, nextAt: null, toldOutage: false, toldRate: false, sentAt: 0 };
    saveList({ ...empty, name: "old" });
    saveList({ ...empty, name: "paused", paused: true });
    pruneOpenLists();
    expect(getList({ app: "ci", name: "old" })).toBeUndefined();
    expect(getList({ app: "ci", name: "paused" })).toBeDefined();
  });
});
