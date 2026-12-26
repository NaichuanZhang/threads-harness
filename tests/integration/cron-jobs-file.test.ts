// jobs.json is edited by hand too. A mistake in it must never cost the jobs in it.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CronJobCreate } from "../../src/cron/types.js";

const OPERATOR = "100000000000000001";
const CHANNEL = "100000000000000002";
const dir = mkdtempSync(join(tmpdir(), "cron-file-"));
vi.stubEnv("DISCORDCLAW_DATA_DIR", dir);
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);

const { CronService } = await import("../../src/cron/service.js");
const { handleInteraction, setCommandsCronService } = await import("../../src/bot/commands.js");

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2030-01-01T09:00:00Z");
const folder = join(dir, "cron");
const file = join(folder, "jobs.json");

const job = (over: Partial<CronJobCreate>): CronJobCreate => ({
  name: "reminder", enabled: true, schedule: { type: "at", timestamp: NOW + HOUR },
  payload: { kind: "systemEvent", text: "take a break" }, delivery: { channelId: CHANNEL }, ...over,
});
const saved = (...ids: string[]) => ids.map((id) => ({ ...job({ name: id }), id, state: {} }));
const json = (jobs: object[]) => JSON.stringify({ version: 1, jobs }, null, 2);
/** What a person leaves behind who removed the last lines of the file. */
const broken = (jobs: object[]) => json(jobs).slice(0, -4);

let service: InstanceType<typeof CronService>;
/** The name of each job that was posted. */
let posted: string[];
let errors: ReturnType<typeof vi.spyOn>;

const write = (content: string) => writeFileSync(file, content);
const read = () => readFileSync(file, "utf8");
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const ids = () => service.list().map((j) => j.id);
/** The versions of jobs.json that were kept aside. */
const kept = () => readdirSync(folder).filter((name) => name.startsWith("jobs.unread-")).map((name) => readFileSync(join(folder, name), "utf8"));

function boot(content?: string) {
  if (content !== undefined) write(content);
  service = new CronService();
  service.setSendToDiscord(async (_channel, text) => void posted.push(text));
  service.start();
}

async function cron(sub: string, id?: string): Promise<string> {
  setCommandsCronService(service);
  const replies: { content?: string; embeds?: { toJSON(): { description?: string } }[] }[] = [];
  const reply = async (r: (typeof replies)[number]) => void replies.push(r);
  await handleInteraction({
    commandName: "cron", guildId: null, channelId: CHANNEL, user: { id: OPERATOR, tag: "someone" },
    options: { getSubcommand: () => sub, getString: () => id ?? null, getChannel: () => null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true, reply, deferReply: async () => {}, editReply: reply,
  } as never);
  return replies[0]!.content ?? replies[0]!.embeds![0]!.toJSON().description!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  posted = [];
});

afterEach(() => {
  service.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a jobs.json that cannot be read when the bot starts", () => {
  const two = saved("one", "two");

  it.each([
    ["a missing bracket", broken(two), /JSON/],
    ["a misspelled list", JSON.stringify({ version: 1, job: two }), /"jobs"/],
    ["only the list", JSON.stringify(two), /"jobs"/],
    ["a list under a name", JSON.stringify({ version: 1, jobs: { one: two[0] } }), /"jobs"/],
    ["a job that is no object", JSON.stringify({ version: 1, jobs: [two[0], null] }), /object/],
    ["a job without a schedule", JSON.stringify({ version: 1, jobs: [two[0], { ...two[1], schedule: undefined }] }), /schedule/],
    ["nothing in it", "", /JSON/],
  ])("is left as it is, and every change says why it is refused: %s", async (_name, content, reason) => {
    boot(content);
    expect(() => service.add(job({}))).toThrow(reason);
    expect(() => service.update("one", { enabled: false })).toThrow(reason);
    expect(() => service.remove("one")).toThrow(reason);
    await wait(HOUR + MINUTE);
    service.stop();
    expect(read()).toBe(content);
    expect(kept()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("is named by every /cron command, instead of an empty list", async () => {
    boot(broken(two));
    for (const sub of ["list", "show", "add", "set-model", "remove", "enable", "disable", "run", "history"]) {
      expect(await cron(sub, "one"), sub).toMatch(/jobs\.json.*JSON/s);
    }
    expect(read()).toBe(broken(two));
  });

  it("is reported once, not every minute", async () => {
    boot(broken(two));
    await wait(10 * MINUTE);
    expect(errors).toHaveBeenCalledTimes(1);
    write(broken(saved("one")));
    await wait(10 * MINUTE);
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it("is picked up within a minute once it is repaired", async () => {
    boot(broken(two));
    await wait(10 * MINUTE);
    write(json(two));
    await wait(MINUTE);
    expect(ids()).toEqual(["one", "two"]);
    await wait(HOUR);
    expect(posted).toHaveLength(2);
  });

  it("is picked up at once when somebody uses the jobs", async () => {
    boot(broken(two));
    write(json(two));
    expect(await cron("list")).toContain("one");

    service.stop();
    boot(broken(two));
    write(json(two));
    service.add(job({ id: "three" }));
    expect(ids()).toEqual(["one", "two", "three"]);
    expect(JSON.parse(read()).jobs).toHaveLength(3);
  });

  it("is then treated as at a start: a missed one-shot job runs, a recurring one waits for its time", async () => {
    const past = { state: { nextRunAtMs: NOW - HOUR } };
    const jobs = [
      { ...job({ schedule: { type: "at", timestamp: NOW - HOUR }, payload: { kind: "systemEvent", text: "once" } }), id: "once", ...past },
      { ...job({ schedule: { type: "cron", expression: "0 12 * * *", tz: "UTC" }, payload: { kind: "systemEvent", text: "daily" } }), id: "daily", ...past },
    ];
    boot(broken(jobs));
    write(json(jobs));
    await wait(2 * MINUTE);
    expect(posted).toEqual(["once"]);
    await wait(3 * HOUR);
    expect(posted).toEqual(["once", "daily"]);
  });

  it("no longer stands in the way once it is deleted", async () => {
    boot(broken(two));
    rmSync(file);
    service.add(job({ id: "new" }));
    expect(JSON.parse(read()).jobs).toMatchObject([{ id: "new" }]);
  });
});

describe("a jobs.json that is changed by hand while the bot runs", () => {
  beforeEach(() => boot(json(saved("one"))));

  it("keeps the jobs running after a mistake, and keeps the text aside before it is replaced", async () => {
    const edit = broken(saved("one", "two"));
    write(edit);
    await wait(10 * MINUTE);
    expect(read()).toBe(edit);
    expect(errors).toHaveBeenCalledTimes(1);

    await wait(HOUR);
    expect(posted).toHaveLength(1);
    expect(kept()).toEqual([edit]);
    expect(JSON.parse(read()).jobs).toMatchObject([{ id: "one", state: { lastRunStatus: "ok" } }]);
  });

  it("takes the repaired text", async () => {
    write(broken(saved("one", "two")));
    await wait(10 * MINUTE);
    write(json(saved("one", "two")));
    await wait(MINUTE);
    expect(ids()).toEqual(["one", "two"]);
    expect(kept()).toEqual([]);
  });

  it("does not lose a job written into it just before another one is added", () => {
    write(json(saved("one", "two")));
    service.add(job({ id: "three" }));
    expect(JSON.parse(read()).jobs.map((j: { id: string }) => j.id)).toEqual(["one", "two", "three"]);
    expect(service.get("two")!.state.nextRunAtMs).toBe(NOW + HOUR);
  });

  it("keeps a mistake aside that is saved in the middle of a run", async () => {
    const edit = broken(saved("one", "two"));
    service.setSendToDiscord(async () => write(edit));
    await service.forceRun("one");
    expect(kept()).toEqual([edit]);
    expect(ids()).toEqual(["one"]);
  });

  describe("in the middle of a run", () => {
    const [one, two] = saved("one", "two");
    const edit = json([one!, { ...two!, enabled: false }, ...saved("three")]);
    beforeEach(() => {
      service.stop();
      boot(json([one!, two!]));
    });

    it.each([
      ["while the message is sent", () => service.setSendToDiscord(async () => { posted.push("sent"); write(edit); })],
      ["while the message fails", () => service.setSendToDiscord(async () => { posted.push("sent"); write(edit); throw new Error("no"); })],
    ])("takes the change over: %s", async (_name, prepare) => {
      prepare();
      await wait(HOUR);
      expect(kept()).toEqual([]);
      expect(ids()).toEqual(["one", "two", "three"]);
      expect(service.get("two")!.enabled).toBe(false);
      expect(posted).toHaveLength(1); // two was due as well
    });

    it("takes the change over while the channel is checked, and does not run a job that it switches off", async () => {
      service.setCheckChannel(async () => write(json([{ ...one!, enabled: false }, { ...two!, enabled: false }])));
      await wait(HOUR + MINUTE);
      expect(posted).toEqual([]);
      expect(kept()).toEqual([]);
    });
  });

  it.each([true, false])("does not post a job again when its old text comes back after it ran (deleteAfterRun: %s)", async (deleteAfterRun) => {
    service.add(job({ id: "once", deleteAfterRun }));
    const old = read();
    await wait(HOUR + MINUTE);
    expect(posted).toHaveLength(2);
    write(old);
    await wait(2 * HOUR);
    expect(posted).toHaveLength(2);
  });

  it("gives a removed recurring job that comes back its next regular time", async () => {
    service.add(job({ id: "daily", schedule: { type: "cron", expression: "0 12 * * *", tz: "UTC" } }));
    const old = read();
    service.remove("daily");
    await wait(4 * HOUR);
    write(old);
    await wait(MINUTE);
    expect(posted).toHaveLength(1);
    expect(service.get("daily")!.state.nextRunAtMs).toBe(NOW + 27 * HOUR);
  });
});

describe("no jobs.json", () => {
  it("starts without jobs, and keeps nothing aside", () => {
    boot();
    service.add(job({ id: "new" }));
    service.add(job({ id: "newer" }));
    expect(ids()).toEqual(["new", "newer"]);
    expect(kept()).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  it("notices one that is written later", async () => {
    boot();
    expect(existsSync(file)).toBe(false);
    write(json(saved("one")));
    await wait(MINUTE);
    expect(ids()).toEqual(["one"]);
    await wait(HOUR);
    expect(posted).toHaveLength(1);
  });
});
