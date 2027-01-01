// A plugin's check: when it runs, what becomes of what it finds, and what the operator can do.
// The programs and the sessions are stand-ins. With both real: plugin-end-to-end.test.ts.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckResult } from "../../src/interface/check-list.js";
import { FakeDiscord, refused, type FakeChannel } from "../helpers/fake-discord.js";

const { agent, program } = vi.hoisted(() => ({
  agent: { busy: new Set<string>(), asked: [] as { id: string; text: string; userName: string; userId: string }[] },
  program: { runs: 0, says: (async () => []) as () => Promise<string[] | object> },
}));
vi.mock("../../src/sdk/unasked-turn.js", () => ({
  submitUnasked: (target: { id: string }, work: { text: string; userName: string; userId: string }) => {
    agent.asked.push({ id: target.id, text: work.text, userName: work.userName, userId: work.userId });
    agent.busy.add(target.id);
  },
}));
vi.mock("../../src/sdk/index.js", () => ({ isSdkSessionBusy: (id: string) => agent.busy.has(id) }));
vi.mock("../../src/plugins/check.js", async (original) => ({
  ...(await original<typeof import("../../src/plugins/check.js")>()),
  runCheck: async (): Promise<CheckResult> => {
    program.runs++;
    const said = await program.says();
    const items = Array.isArray(said) ? said.map((id) => ({ id, text: `${id} failed` })) : [];
    return { text: "Fix them.", items, againAfterMs: 4 * HOUR, maxTries: 2, ...(Array.isArray(said) ? {} : said) };
  },
}));

// It looks for programs to start every five seconds, and here whole days go by. See plugin-programs.test.ts.
vi.spyOn((await import("../../src/plugins/services.js")).ServiceKeeper.prototype, "start").mockImplementation(() => {});

const { getConfig, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { threadEvents } = await import("../../src/shared/thread-events.js");
const { AppInterface } = await import("../../src/interface/index.js");
const { listKeyOf } = await import("../../src/interface/check-list.js");
const { allLists, getList } = await import("../../src/interface/store.js");
const { change, keyOf, PLUGINS_DIR } = await import("../../src/plugins/store.js");
const { findPlugins } = await import("../../src/plugins/service.js");
const { add, handlePluginClick, remove } = await import("../../src/bot/plugins.js");
const { checkLines, noteUpdated } = await import("../../src/bot/plugin-check.js");
const wakes = await import("../../src/bot/wakes.js");

vi.stubEnv("DISCORDCLAW_CONFIG", path.join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS", "MENTION_ONLY_GUILD_IDS"]) vi.stubEnv(name, "");

const OPERATOR = "100000000000000001";
const MENTION_ONLY = "100000000000000022";
const MIN = 60_000, HOUR = 60 * MIN;

let discord: FakeDiscord;
let channel: FakeChannel;
let apps: InstanceType<typeof AppInterface>;
let root: string;
let id: string;
let version = 0;

function configure(more: object = {}): void {
  writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, mentionOnlyGuildIds: [MENTION_ONLY] }, ...more }) + " ".repeat(++version));
  resetAppConfigCache();
}
/** And what follows from it: a result, its thread, the wake. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let n = 0; n < 5; n++) await vi.advanceTimersByTimeAsync(5);
}
const plugin = () => findPlugins().find((one) => one.id === id)!;
const list = () => getList(listKeyOf(keyOf(id)));
const states = () => Object.fromEntries((list()?.items ?? []).map((item) => [item.id, item.goneAt === undefined ? item.state : `${item.state}, gone`]));
const threads = () => [...discord.channels.values()].filter((one) => one.isThread());
const dms = () => [...discord.channels.values()].filter((one) => one.isDMBased()).flatMap((one) => one.said);
const finds = (...ids: string[]) => void (program.says = async () => ids);
const fails = (why = "GitHub is down.") => void (program.says = async () => { throw new Error(why); });
async function turnEnds(how: "done" | "error" | "person" = "done"): Promise<void> {
  const busy = [...agent.busy];
  agent.busy.clear();
  for (const channelId of busy) threadEvents.emit("ended", { channelId, how });
  await pass(0);
}

/** A click on the card, and what the card says then. */
async function press(what: string, where: FakeChannel = channel): Promise<{ content: string; components: { components: { custom_id: string; label?: string }[] }[] }> {
  const said: any[] = [];
  const keep = async (card: any) => void said.push(card);
  const click = {
    customId: `plugin:${keyOf(id)}:${what}`, user: { id: OPERATOR }, channelId: where.id, channel: where,
    isButton: () => true, isModalSubmit: () => false, isAnySelectMenu: () => false,
    deferUpdate: async () => {}, update: keep, editReply: keep, reply: keep,
  };
  await handlePluginClick(click as never, () => "");
  await pass(0);
  return said.at(-1);
}
const labels = (card: Awaited<ReturnType<typeof press>>) => card.components.flatMap(({ components }) => components.map(({ label }) => label));

function start(): void {
  apps = new AppInterface(discord.connect());
  apps.startWaking();
}
/** On, and it wakes agents in the channel. */
async function wakesHere(): Promise<void> {
  await press("wake-all");
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  initDb();
  for (const table of ["open_lists", "config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
  rmSync(PLUGINS_DIR, { recursive: true, force: true });
  agent.busy.clear();
  agent.asked = [];
  program.runs = 0;
  finds();
  configure();
  root = mkdtempSync(path.join(tmpdir(), "th-check-"));
  mkdirSync(path.join(root, "disk"));
  writeFileSync(path.join(root, "disk/plugin.json"), JSON.stringify({ name: "disk", description: "Looks at disks.", extensions: { "dev.threads-harness": { interface: 2, settings: { limit: { type: "string", title: "Limit" } }, check: { command: ["node", "check.mjs"], every: "5m" } } } }));
  writeFileSync(path.join(root, "disk/check.mjs"), "");
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  ({ id } = add(path.join(root, "disk")));
  change(id, { on: true, places: [channel.id] });
  start();
});
afterEach(() => {
  apps.stop();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("the check", () => {
  it("does not run before a channel is chosen, and then every few minutes", async () => {
    await pass(HOUR);
    expect(program.runs).toBe(0);
    await wakesHere();
    expect(program.runs).toBe(1);
    await pass(15 * MIN);
    expect(program.runs).toBe(4);
    change(id, { on: false });
    await pass(HOUR);
    expect(program.runs).toBe(4);
  });

  it("opens a thread for what is new, mentions the operator there, and wakes an agent", async () => {
    await wakesHere();
    finds("home", "backup");
    await pass(5 * MIN);
    const [thread] = threads();
    expect(threads()).toHaveLength(1);
    expect(thread!.parentId).toBe(channel.id);
    expect(channel.said).toEqual([]);
    expect(thread!.said).toEqual([`<@${OPERATOR}> 🔔 **disk** · 2 open items\n- \`home\` home failed\n- \`backup\` backup failed\n-# An agent looks at them. \`/stop\` here puts them on hold.`]);
    expect(agent.asked).toEqual([{ id: thread!.id, userId: OPERATOR, userName: "plugin disk", text: expect.stringMatching(/^Fix them\.\n\nOpen now:\n- home: home failed \(new\)[^]+a plugin the operator switched on/) }]);
    await turnEnds();
    await pass(HOUR);
    expect(agent.asked).toHaveLength(1);
  });

  it("asks again after the wait, then tells the operator, and starts no thread for what comes meanwhile", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    finds("home", "backup");
    await pass(5 * MIN);
    expect(agent.asked).toHaveLength(2);
    expect(agent.asked[1]!.text).toContain("If a person here has said to leave it");
    await turnEnds();
    await pass(4 * HOUR + 6 * MIN);
    expect(agent.asked).toHaveLength(3);
    await turnEnds();
    await pass(12 * HOUR);
    expect(agent.asked).toHaveLength(3);
    expect(threads()).toHaveLength(1);
    expect(threads()[0]!.said.at(-1)).toMatch(/<@\d+> 🔕 \*\*disk\*\*: 2 open items after 2 wakes, so I stopped asking[^]+until it was fine for an hour/);
  });

  it("takes something that is missing for a moment for the same when it is back", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    for (let n = 0; n < 24; n++) {
      finds(...(n % 2 ? ["home"] : []));
      await pass(5 * MIN);
      await turnEnds();
    }
    expect(agent.asked).toHaveLength(1);
    expect(threads()).toHaveLength(1);
    finds();
    await pass(5 * MIN);
    expect(states()).toEqual({ home: "woken, gone" });
    await pass(HOUR + 5 * MIN);
    expect(states()).toEqual({});
  });

  it("goes on in the same thread for half a day, and then opens another", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    finds();
    await pass(2 * HOUR);
    finds("home");
    await pass(5 * MIN);
    expect([agent.asked.length, threads().length]).toEqual([2, 1]);
    await turnEnds();
    finds();
    await pass(13 * HOUR);
    finds("home");
    await pass(5 * MIN);
    expect([agent.asked.length, threads().length]).toEqual([3, 2]);
    expect(threads()[1]!.said[0]).toContain(`<@${OPERATOR}>`);
  });

  it("wakes, asks and tells nobody on old news: it looks first", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    fails();
    await pass(12 * HOUR);
    expect(agent.asked).toHaveLength(1); // it was due hours ago
    expect(states()).toEqual({ home: "woken" });
    finds("home");
    await pass(11 * MIN);
    expect(agent.asked).toHaveLength(2);
    await turnEnds();
    apps.stop();
    await pass(5 * HOUR); // the bot is off, and a person repairs it
    finds();
    start();
    await pass(10 * MIN);
    expect(agent.asked).toHaveLength(2);
  });

  it("wakes at most ten times a day, whatever a plugin does, and says so once", async () => {
    await wakesHere();
    let n = 0;
    program.says = async () => [`disk at ${++n}`];
    for (let i = 0; i < 40; i++) {
      await pass(5 * MIN);
      await turnEnds();
    }
    expect(agent.asked).toHaveLength(10);
    expect(list()!.paused).toBe(true);
    const told = threads().flatMap((one) => one.said).filter((line) => line.includes("10 times in a day"));
    expect(told).toHaveLength(1);
    const { app, name } = list()!;
    await wakes.handleWakesClick({ customId: "wakes:goon", isStringSelectMenu: () => true, values: [`${app}/${name}`], channelId: channel.id, user: { id: OPERATOR }, update: async () => {} } as never);
    await pass(0);
    expect(agent.asked).toHaveLength(11);
  });
});

describe("what is counted", () => {
  it("something that was missing for more than an hour is new, also for a check that looks once a day", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    finds();
    await pass(5 * MIN);
    apps.stop();
    await pass(20 * HOUR);
    finds("home");
    start();
    await pass(10_000);
    expect([states(), agent.asked.length]).toEqual([{ home: "woken" }, 2]);
  });

  it("a turn that ended while something was missing is over, also for the next start of the bot", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    finds();
    await pass(5 * MIN);
    await turnEnds();
    finds("home");
    await pass(5 * MIN);
    apps.stop();
    start();
    await pass(HOUR);
    expect(agent.asked).toHaveLength(1);
    await pass(3 * HOUR);
    expect(agent.asked).toHaveLength(2);
    expect(agent.asked[1]!.text).not.toContain("before a restart");
  });

  it("somebody who stops the agent while nothing is open does not get it back sooner", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    finds();
    await pass(5 * MIN);
    wakes.holdItems(threads()[0]!.id);
    finds("home");
    await pass(5 * MIN);
    apps.stop();
    start();
    await pass(HOUR);
    expect(agent.asked).toHaveLength(1);
  });

  it("wakes that came to nothing because the model did not answer do not use up the day", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    for (let n = 0; n < 40; n++) {
      await turnEnds("error");
      await pass(31 * MIN);
    }
    expect(agent.asked.length).toBeGreaterThan(20);
    expect(list()!.paused).toBe(false);
  });

  it("a check does not run all the time because Discord does not answer, or not at all because the clock was wrong", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    const [thread] = threads();
    thread!.problem = Object.assign(new Error("503"), { status: 503 });
    await pass(4 * HOUR);
    const { runs } = program;
    await pass(5 * HOUR);
    expect(program.runs - runs).toBeLessThan(80); // 60 of them are its own
    thread!.problem = undefined;
    vi.setSystemTime(Date.now() - 24 * HOUR);
    const before = program.runs;
    await pass(30 * MIN);
    expect(program.runs - before).toBeGreaterThan(3);
  });
});

describe("a check that fails", () => {
  it("changes nothing, is tried again, and the operator hears of it once after two hours, also over a restart", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    fails("Token ``` is old.");
    await pass(HOUR);
    apps.stop();
    start();
    expect(states()).toEqual({ home: "woken" });
    expect(dms()).toEqual([]);
    await pass(HOUR + 10 * MIN);
    expect(dms()).toEqual([expect.stringMatching(/The check of \*\*disk\*\* has failed since <t:\d+:t>[^]+Token ˋˋˋ is old\.\n```$/)]);
    await pass(5 * HOUR);
    expect(dms()).toHaveLength(1);
    finds("home");
    await pass(10 * MIN);
    expect(JSON.parse(getConfig(`plugin_check:${keyOf(id)}`)!)).toMatchObject({ failures: 0 });
  });

  it("is what a plugin has that cannot be used any more: the operator hears of it, and /wakes still has what is open", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    const file = path.join(root, "disk/plugin.json"), manifest = readFileSync(file, "utf8");
    writeFileSync(file, "{");
    await pass(3 * HOUR);
    expect(dms()).toEqual([expect.stringMatching(/The check of \*\*disk\*\* has failed since[^]+plugin\.json is not valid JSON/)]);
    expect(wakes.wakesView(channel.id).content).toMatch(/\*\*disk\*\* in <#\d+> · ⚠️ not now: plugin\.json is not valid JSON[^]+`home`/);
    const { runs } = program;
    writeFileSync(file, manifest);
    await pass(11 * MIN);
    expect(program.runs).toBeGreaterThan(runs);
  });

  it("is said at once when nobody can know which plugins are on", async () => {
    await wakesHere();
    const file = path.join(PLUGINS_DIR, "state.json"), state = readFileSync(file, "utf8");
    writeFileSync(file, "{");
    await pass(HOUR);
    expect(dms()).toEqual([expect.stringMatching(/No check of a plugin runs any more: plugins\/state\.json in the data folder cannot be read/)]);
    writeFileSync(file, state);
    const { runs } = program;
    await pass(10 * MIN);
    expect(program.runs).toBeGreaterThan(runs);
  });

  it("does not count when another version is in use by the time it ends, and says nothing about that one", async () => {
    await wakesHere();
    fails();
    await pass(5 * MIN);
    expect((await press("here")).content).toContain("failing since");
    let answer: (ids: string[]) => void = () => {};
    program.says = () => new Promise((resolve) => (answer = resolve));
    await pass(10 * MIN);
    cpSync(path.join(root, "disk"), path.join(root, "newer"), { recursive: true });
    change(id, { dir: path.join(root, "newer") });
    noteUpdated(id);
    expect(checkLines(plugin()).join()).not.toContain("failing"); // which would send the operator back
    finds();
    answer(["home"]);
    await pass(MIN);
    expect(states()).toEqual({});
    expect(agent.asked).toEqual([]);
  });

  it("does not count when its settings were changed while it ran, and is asked again with the new ones", async () => {
    await wakesHere();
    let answer: (ids: string[]) => void = () => {};
    program.says = () => new Promise((resolve) => (answer = resolve));
    await pass(5 * MIN);
    change(id, { settings: { limit: "80" } });
    const old = answer;
    old(["home"]);
    await pass(100);
    expect(states()).toEqual({});
    answer(["backup"]);
    await pass(100);
    expect(states()).toEqual({ backup: "woken" });
  });
});

describe("the operator", () => {
  it("sees what it finds before anybody is woken, and can have only new things wake", async () => {
    finds("home");
    const asked = await press("wake-here");
    expect(asked.content).toMatch(/The check works, and finds 1 open:\n- `home` home failed\nIs an agent to look at it now\?/);
    expect(labels(asked).slice(-2)).toEqual(["Only for new ones", "Wake for these"]);
    expect(plugin().entry.wakesIn).toBeUndefined();

    const chosen = await press("wake-new");
    expect(chosen.content).toMatch(/last <t:\d+:R>: 1 open \(1 on hold\)[^]+Wakes an agent in:\*\* <#\d+>[^]+What is open now is on hold/);
    expect(labels(chosen)).toContain("Wake nobody");
    await pass(2 * HOUR);
    expect(agent.asked).toEqual([]);
    finds("home", "backup");
    await pass(5 * MIN);
    expect(agent.asked[0]!.text).toMatch(/- backup: backup failed \(new\)\n- home: home failed \(open for \d+ (?:min|h), held by a person: leave it alone\)/);
  });

  it("hears at once that a check does not work, and nothing is saved then", async () => {
    fails("The repository has to look like owner/name.");
    expect((await press("wake-here")).content).toContain("❌ The repository has to look like owner/name");
    expect(plugin().entry.wakesIn).toBeUndefined();
  });

  it.each<[string, () => FakeChannel, RegExp]>([
    ["in a DM", () => discord.dm(OPERATOR), /needs a text channel/],
    ["in a forum", () => discord.channel(ChannelType.GuildForum), /needs a text channel/],
    ["where it only answers mentions", () => { const one = discord.channel(ChannelType.GuildText, { guildId: MENTION_ONLY }); apps.stop(); start(); return one; }, /only answer mentions/],
    ["where it is switched off", () => { setChannelConfig(channel.id, { enabled: false }); return channel; }, /switched off/],
    ["where an agent has a profile", () => { configure({ profiles: { helper: { instructions: "x.md", shell: "none", places: [`discord:${channel.id}`] } } }); return channel; }, /has a profile/],
    ["where guests read along", () => { configure({ discord: { operatorUserId: OPERATOR, guestThreads: [{ threadId: channel.id, userIds: ["100000000000000009"], promptFile: "p.md" }] } }); return channel; }, /guests read along/],
  ])("cannot be woken %s", async (_where, make, why) => {
    const where = make();
    expect((await press("wake-here", where)).content).toMatch(why);
    expect(plugin().entry.wakesIn).toBeUndefined();
  });

  it("who stops the agent, or everything, is not asked again", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    expect(wakes.holdWakes(threads()[0]!.id)).toContain("1 open item from apps on hold");
    await turnEnds("person");
    await pass(9 * HOUR);
    expect(agent.asked).toHaveLength(1);
    expect(wakes.wakesView(channel.id).content).toMatch(/\*\*disk\*\* in <#\d+>\n- `home` home failed · ✋ on hold/);
  });

  it("can stop everything while nothing is open and there are no apps", async () => {
    await wakesHere();
    expect(wakes.stopWakes()).toContain("Apps wake no agent any more");
    finds("home");
    await pass(HOUR);
    expect([agent.asked, threads()]).toEqual([[], []]);
    expect((await press("on")).content).toContain("while everything is stopped");
  });

  it("who turns it off and on gets no second agent for the same", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await press("off");
    expect(wakes.wakesView(channel.id).content).toBe("No app has anything open.");
    expect(wakes.holdWakes(threads()[0]!.id)).toBe(""); // it says nothing about a list that /wakes does not show
    await press("on");
    await pass(HOUR);
    expect([agent.asked.length, threads().length]).toEqual([1, 1]);
  });

  it("who chooses another channel sees that an agent knows of it already, and gets the next one there", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    const [first] = threads();
    const other = discord.channel(ChannelType.GuildText);
    await press("wake-nobody");
    expect((await press("wake-here", other)).content).toContain(`home failed · an agent knows, in <#${first!.id}>`);
    expect((await press("wake-new", other)).content).toMatch(/What is open now is on hold[^]+it wakes an agent in a new thread here/);
    expect(plugin().entry).toMatchObject({ wakesIn: other.id, places: [channel.id, other.id] });
    await pass(5 * HOUR);
    expect(agent.asked).toHaveLength(1);
    finds("home", "backup");
    await pass(5 * MIN);
    expect(threads().at(-1)!.parentId).toBe(other.id);
    expect(agent.asked[1]!.text).toContain("home: home failed (open for 5 h, held by a person: leave it alone)");

    await press("wake-nobody", other);
    expect((await press("wake-all")).content).toContain("An agent starts now, in a new thread here");
    await pass(MIN); // it shares a wake with what came less than a minute after the last one
    expect(agent.asked).toHaveLength(3);
  });

  it("can change where it is on while the check runs for a button, and what is said is true", async () => {
    let answer: (ids: string[]) => void = () => {};
    program.says = () => new Promise((resolve) => (answer = resolve));
    const other = discord.channel(ChannelType.GuildText);
    const pressed = press("wake-all", other);
    await pass(0);
    await press("everywhere");
    expect(await press("wake-all", other)).toBeUndefined(); // a second click
    answer(["home"]);
    expect((await pressed).content).toContain("An agent starts now");
    expect(plugin().entry).toMatchObject({ places: ["everywhere"], wakesIn: other.id });
    wakes.stopWakes();
    program.says = async () => ["home"];
    await press("wake-nobody");
    expect((await press("wake-all")).content).toContain("nobody is woken until somebody presses Go on");
  });

  it("cannot have it wake where another plugin of its name is used", async () => {
    const dir = path.join(root, "first");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "plugin.json"), readFileSync(path.join(root, "disk/plugin.json")));
    writeFileSync(path.join(dir, "check.mjs"), "");
    const mine = id;
    const other = add(dir).id;
    change(other, { on: true, places: ["everywhere"] });
    id = other;
    expect((await press("wake-all")).content).toMatch(/❌ Not in this channel.*the local plugin disk is used there/);
    expect(plugin().entry).toMatchObject({ places: ["everywhere"] });
    expect(plugin().entry.wakesIn).toBeUndefined();
    id = mine;
  });

  it("can end it while the plugin has a problem", async () => {
    await wakesHere();
    const file = path.join(root, "disk/plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    manifest.extensions["dev.threads-harness"].settings.limit.required = true;
    writeFileSync(file, JSON.stringify(manifest));
    expect((await press("wake-nobody")).content).toContain("It wakes nobody any more");
    expect(plugin().entry.wakesIn).toBeUndefined();
  });

  it("who removes it ends all of it", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await remove(plugin());
    expect(allLists()).toEqual([]);
    expect(getConfig(`plugin_check:${keyOf(id)}`)).toBeUndefined();
    await turnEnds();
    const { runs } = program;
    await pass(HOUR);
    expect(program.runs).toBe(runs);
  });
});

describe("the thread", () => {
  it("is not left behind empty when somebody stops it while it is made", async () => {
    await wakesHere();
    finds("home");
    discord.beforeChannel = async () => void setTimeout(() => wakes.holdItems(channel.id));
    const create = channel.threads.create;
    channel.threads.create = async (...args) => { const thread = await create(...args); wakes.holdItems(channel.id); return thread; };
    await pass(5 * MIN);
    expect([agent.asked, threads(), states()]).toEqual([[], [], { home: "held" }]);
  });

  it("that somebody deletes puts what is open on hold, and something new opens another", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    discord.channels.delete(threads()[0]!.id);
    await pass(5 * HOUR);
    expect([states(), agent.asked.length]).toEqual([{ home: "held" }, 1]);
    finds("home", "backup");
    await pass(5 * MIN);
    expect(threads()).toHaveLength(1);
    expect(agent.asked).toHaveLength(2);
  });

  it("that was deleted unnoticed keeps nothing new from being looked at, and Go on works the first time", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    finds();
    await pass(2 * HOUR); // done, and somebody tidies up
    discord.channels.delete(threads()[0]!.id);
    finds("backup");
    await pass(5 * MIN);
    expect([states(), agent.asked.length, threads().length]).toEqual([{ backup: "woken" }, 2, 1]);
    await turnEnds("person");
    wakes.holdItems(threads()[0]!.id);
    discord.channels.delete(threads()[0]!.id);
    const { app, name } = list()!;
    await wakes.handleWakesClick({ customId: "wakes:goon", isStringSelectMenu: () => true, values: [`${app}/${name}`], channelId: channel.id, user: { id: OPERATOR }, update: async () => {} } as never);
    await pass(MIN);
    expect([states(), agent.asked.length, threads().length]).toEqual([{ backup: "woken" }, 3, 1]);
  });

  it("that is hidden from the bot for a while is not given up", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    threads()[0]!.problem = refused(403, 50001);
    await pass(5 * HOUR);
    expect(states()).toEqual({ home: "woken" });
    threads()[0]!.problem = undefined;
    await pass(HOUR);
    expect(agent.asked).toHaveLength(2);
  });

  it("is left when guests are let in there, or an agent with a profile", async () => {
    await wakesHere();
    finds("home");
    await pass(5 * MIN);
    await turnEnds();
    const [first] = threads();
    configure({ discord: { operatorUserId: OPERATOR, guestThreads: [{ threadId: first!.id, userIds: ["100000000000000009"], promptFile: "p.md" }] } });
    finds("home", "backup");
    await pass(5 * MIN);
    expect(agent.asked).toHaveLength(2);
    expect(agent.asked[1]!.id).toBe(threads()[1]!.id);
    expect(states()).toEqual({ home: "held", backup: "woken" });
  });

  it("that Discord refuses is said to the operator once, and not tried every minute", async () => {
    await wakesHere();
    finds("home");
    let tries = 0;
    channel.threads.create = async () => { tries++; throw refused(403, 50013); };
    await pass(3 * HOUR);
    expect(tries).toBe(1);
    expect(dms()).toEqual([expect.stringMatching(/I cannot open a thread there[^]+`\/wakes` has a menu to go on/)]);
    expect(states()).toEqual({ home: "given_up" });
  });
});
