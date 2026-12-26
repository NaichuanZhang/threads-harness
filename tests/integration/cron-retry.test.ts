// What happens to a scheduled job that falls due while there is no connection,
// for example right after the machine wakes up.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CronJobCreate } from "../../src/cron/types.js";

const OPERATOR = "100000000000000001";
const CHANNEL = "100000000000000002";
const dir = mkdtempSync(join(tmpdir(), "cron-"));
vi.stubEnv("DISCORDCLAW_DATA_DIR", dir);
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);

const { CronService } = await import("../../src/cron/service.js");
const { deliverText } = await import("../../src/cron/deliver.js");
const { handleInteraction, setCommandsCronService } = await import("../../src/bot/commands.js");

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DUE = Date.parse("2030-01-01T09:00:00Z");

const offline = () =>
  Object.assign(new Error("getaddrinfo ENOTFOUND discord.test"), { code: "ENOTFOUND", syscall: "getaddrinfo" });
const forbidden = () => Object.assign(new Error("Missing Permissions"), { code: 50013, status: 403 });

const once = { type: "at", timestamp: DUE } as const;
const daily = { type: "cron", expression: "0 9 * * *", tz: "UTC" } as const;
const text = { kind: "systemEvent", text: "take a break" } as const;
const turn = { kind: "agentTurn", message: "check the build" } as const;

const job = (over: Partial<CronJobCreate>): CronJobCreate => ({
  name: "reminder", enabled: true, schedule: once, payload: text, delivery: { channelId: CHANNEL }, ...over,
});

/** When each try started, in seconds after the job fell due. */
let tries: number[] = [];
let delivered = 0;
/** What a try fails with; undefined delivers. */
let failure: (() => Error) | undefined;
let service: InstanceType<typeof CronService>;

async function run(): Promise<string> {
  tries.push((Date.now() - DUE) / SECOND);
  if (failure) throw failure();
  delivered++;
  return "done";
}

function boot() {
  service = new CronService();
  service.setSendToDiscord(async () => void (await run()));
  service.setExecuteAgentTurn(run);
  service.start();
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const only = () => service.list()[0]!;

beforeEach(() => {
  vi.useFakeTimers({ now: DUE - MINUTE });
  vi.spyOn(console, "log").mockImplementation(() => {});
  rmSync(join(dir, "cron"), { recursive: true, force: true });
  tries = [];
  delivered = 0;
  failure = offline;
  boot();
});

afterEach(() => {
  service.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.each([["a posted text", text], ["an agent turn", turn]])("no connection when %s is due", (_name, payload) => {
  it("tries a one-shot job again until it is delivered, once", async () => {
    service.add(job({ payload, deleteAfterRun: true }));
    await wait(5 * MINUTE);
    expect(tries).toEqual([0, 30, 90, 210]);
    expect(only()).toMatchObject({ enabled: true, state: { nextRunAtMs: DUE + 450 * SECOND } });

    failure = undefined;
    await wait(DUE + 2 * HOUR - Date.now());
    expect(delivered).toBe(1);
    expect(service.list()).toEqual([]);
  });

  it("tries a recurring job again, then goes back to its schedule", async () => {
    service.add(job({ payload, schedule: daily }));
    await wait(2 * MINUTE);
    failure = undefined;
    await wait(HOUR);
    expect(delivered).toBe(1);
    expect(only()).toMatchObject({ enabled: true, state: { nextRunAtMs: DUE + 24 * HOUR, lastRunStatus: "ok" } });
    expect(only().state.retry).toBeUndefined();
  });
});

describe("limits", () => {
  it("does not switch off a recurring job because the connection was down", async () => {
    service.add(job({ schedule: { type: "every", intervalMs: MINUTE } }));
    await wait(HOUR);
    expect(tries.length).toBeGreaterThan(10);
    expect(only().enabled).toBe(true);
    expect(only().state.consecutiveErrors ?? 0).toBe(0);
  });

  it("still switches off a recurring job that fails for another reason", async () => {
    failure = forbidden;
    service.add(job({ schedule: { type: "every", intervalMs: MINUTE } }));
    await wait(HOUR);
    expect(tries).toHaveLength(3);
    expect(only().enabled).toBe(false);
  });

  it("stops trying when the next regular run is due", async () => {
    service.add(job({ schedule: { type: "cron", expression: "*/2 * * * *", tz: "UTC" } }));
    await wait(5 * MINUTE + 10 * SECOND);
    expect(tries).toEqual([0, 30, 90, 120, 150, 210, 240]);
  });

  it("gives up on a one-shot job after a day, and switches it off", async () => {
    service.add(job({ deleteAfterRun: true }));
    await wait(25 * HOUR);
    const last = tries.at(-1)!;
    expect(last).toBeGreaterThan(23.8 * 3600);
    expect(last).toBeLessThan(24 * 3600);
    expect(only()).toMatchObject({ enabled: false, state: { lastRunStatus: "error", lastError: "getaddrinfo ENOTFOUND discord.test" } });
    expect(only().state.nextRunAtMs).toBeUndefined();

    failure = undefined;
    await wait(24 * HOUR);
    expect(delivered).toBe(0);
  });

  it("starts a new day of tries when the machine slept through the old one", async () => {
    service.add(job({}));
    await wait(2 * MINUTE);
    vi.setSystemTime(DUE + 60 * HOUR); // asleep: the clock moves, the timers do not
    await wait(100 * SECOND);
    expect(only()).toMatchObject({ enabled: true, state: { retry: { attempts: 2 } } });
  });

  it("fails at once when trying again cannot help", async () => {
    failure = forbidden;
    service.add(job({ deleteAfterRun: true }));
    await wait(HOUR);
    expect(tries).toEqual([0]);
    expect(only()).toMatchObject({ enabled: false, state: { lastError: "Missing Permissions" } });
  });
});

describe("Discord takes the channel check but answers 5xx to the message", () => {
  const send = async () => {
    tries.push((Date.now() - DUE) / SECOND);
    throw Object.assign(new Error("Service Unavailable"), { status: 503 });
  };
  const client = { channels: { fetch: async () => ({ id: CHANNEL, type: 1, send }) } };
  const post = (channelId: string, content: string) => deliverText(client, channelId, content);
  beforeEach(() => service.setSendToDiscord(post));

  it("does not try that run again, but keeps a recurring job on", async () => {
    service.add(job({ schedule: { type: "every", intervalMs: 5 * MINUTE } }));
    await wait(HOUR);
    expect(tries.length).toBeGreaterThan(10);
    expect(tries[1]! - tries[0]!).toBe(300);
    expect(only()).toMatchObject({ enabled: true, state: { lastRunStatus: "error" } });
    expect(only().state.consecutiveErrors ?? 0).toBe(0);
  });

  it("switches a one-shot job off, because its message may have arrived", async () => {
    service.add(job({}));
    await wait(HOUR);
    expect(tries).toEqual([0]);
    expect(await cron("list")).toMatch(/^🔴[^]*Failed.*may have arrived/);
  });

  it("does not try a waiting run again after /cron run ended this way", async () => {
    service.setSendToDiscord(async () => { throw offline(); });
    const { id } = service.add(job({}));
    await wait(MINUTE + SECOND);
    expect(only().state.retry).toBeDefined();
    service.setSendToDiscord(post);
    await service.forceRun(id);
    await wait(HOUR);
    expect(tries).toEqual([1]);
    expect(only().enabled).toBe(false);
  });
});

describe("the schedule of a job that runs every so often", () => {
  /** A job of this kind that ran one interval ago, so that it is due again at DUE. */
  const every = (intervalMs: number) =>
    bootWith([{ ...job({ schedule: { type: "every", intervalMs } }), id: "every", state: { lastRunAtMs: DUE - intervalMs } }]);
  const until = (hour: number) => wait(DUE + hour * HOUR - Date.now());
  const nextHour = () => (only().state.nextRunAtMs! - DUE) / HOUR;

  /** Hours at which the job is delivered, when the connection returns after `down` hours. */
  async function deliveries(intervalMs: number, down: number, hours: number): Promise<number[]> {
    const at: number[] = [];
    every(intervalMs);
    service.setSendToDiscord(async () => {
      await run();
      at.push((Date.now() - DUE) / HOUR);
    });
    await until(down);
    failure = undefined;
    await until(hours);
    return at;
  }

  it.each([
    ["5 minutes", 5 * MINUTE, 220 / 3600],
    ["hour", HOUR, 3500 / 3600],
    ["day", 24 * HOUR, 23.997],
  ])("still runs on time when the connection returns just before: every %s", async (_name, interval, down) => {
    const next = interval / HOUR;
    expect(await deliveries(interval, down, next + 0.01)).toEqual([next]);
  });

  it("does not move after a try that worked", async () => {
    const [late, ...rest] = await deliveries(24 * HOUR, 5, 73);
    expect(late).toBeCloseTo(5, 0);
    expect(rest).toEqual([24, 48, 72]);
  });

  it("does not move after giving up", async () => {
    expect(await deliveries(3 * 24 * HOUR, 26, 145)).toEqual([72, 144]);
  });

  it("does not move when the machine slept through the tries", async () => {
    every(3 * 24 * HOUR);
    await until(1);
    vi.setSystemTime(DUE + 30 * HOUR); // asleep: the clock moves, the timers do not
    failure = undefined;
    await until(31);
    expect(delivered).toBe(1);
    expect(nextHour()).toBe(72);
  });

  it("does not move after a restart, also when that cut off a try", async () => {
    every(24 * HOUR);
    await until(2);
    service.stop();
    boot();
    await until(4);
    expect(only().state.retry!.attempts).toBeGreaterThan(20);
    service.setSendToDiscord(() => new Promise(() => {}));
    await until(5);
    expect(only().state.nextRunAtMs).toBeUndefined();
    service.stop();
    boot();
    expect(nextHour()).toBe(24);
  });

  it("starts from now with a new interval", async () => {
    every(24 * HOUR);
    await wait(MINUTE + SECOND);
    service.update("every", { schedule: { type: "every", intervalMs: 2 * HOUR } });
    expect(nextHour()).toBe(2);
    expect(only().state.retry).toBeUndefined();
  });

  it("tries the next run without a gap when it fell due during a slow try", async () => {
    every(5 * MINUTE);
    service.setSendToDiscord(async () => {
      tries.push((Date.now() - DUE) / SECOND);
      await new Promise((resolve) => setTimeout(resolve, 2 * MINUTE)); // then the request times out
      throw offline();
    });
    await wait(10 * MINUTE);
    // The first try ends at 120 s, so the next run is due at 420 s, during the third.
    expect(tries).toEqual([0, 150, 330, 480]);
  });
});

describe("a restart of the bot", () => {
  it("keeps the retry of either kind of job, and its place in the backoff", async () => {
    service.add(job({ name: "one-shot" }));
    service.add(job({ name: "daily", schedule: daily }));
    await wait(MINUTE + 40 * SECOND); // two tries each, the next one is due at 90 s
    expect(tries).toEqual([0, 0, 30, 30]);

    service.stop();
    vi.setSystemTime(DUE + 100 * SECOND);
    boot();
    await wait(SECOND);
    expect(tries.slice(4)).toEqual([100, 100]);
    expect(service.list().map((j) => j.state.retry?.attempts)).toEqual([3, 3]);

    failure = undefined;
    await wait(HOUR);
    expect(delivered).toBe(2);
  });

  it("runs a one-shot job that fell due while the bot was down", async () => {
    failure = undefined;
    service.add(job({}));
    service.stop();
    vi.setSystemTime(DUE + 5 * MINUTE);
    boot();
    await wait(SECOND);
    expect(delivered).toBe(1);
  });

  it("does not repeat a run that was cut off, because it may have been delivered", async () => {
    service.setSendToDiscord(() => { tries.push(0); return new Promise(() => {}); });
    service.add(job({}));
    await wait(2 * MINUTE);
    expect(tries).toHaveLength(1);

    service.stop();
    failure = undefined;
    boot();
    await wait(HOUR);
    expect(delivered).toBe(0);
    expect(only()).toMatchObject({ enabled: false, state: { lastRunStatus: "skipped" } });
  });

  it.each([
    ["the first try failed", async () => wait(MINUTE + SECOND)],
    ["it was tested with /cron run", async (id: string) => {
      failure = undefined;
      await service.forceRun(id);
    }],
  ])("does not show an older result for a run that was cut off: %s", async (_name, before) => {
    const { id } = service.add(job({}));
    await before(id);
    expect(only().state.lastRunStatus).toBeDefined();
    service.setSendToDiscord(() => new Promise(() => {}));
    await wait(2 * MINUTE);
    service.stop();
    boot();
    expect(await cron("list")).toMatch(/^🔴[^]*Skipped: `its time passed.*may have arrived`$/);
  });
});

describe("the channel check before a run", () => {
  let check: (channelId: string) => Promise<void>;
  beforeEach(() => service.setCheckChannel((id) => check(id)));

  it.each([["a posted text", text], ["an agent turn", turn]])("holds back %s until there is a connection", async (_name, payload) => {
    const asked: string[] = [];
    check = async (id) => { asked.push(id); throw offline(); };
    failure = undefined;
    service.add(job({ payload }));
    await wait(MINUTE + 40 * SECOND);
    expect(asked).toEqual([CHANNEL, CHANNEL]);
    expect(tries).toEqual([]);

    check = async () => {};
    await wait(HOUR);
    expect(delivered).toBe(1);
  });

  it("fails a job at once when its channel is gone", async () => {
    check = async () => { throw Object.assign(new Error("Unknown Channel"), { code: 10003, status: 404 }); };
    service.add(job({}));
    await wait(HOUR);
    expect(tries).toEqual([]);
    expect(only()).toMatchObject({ enabled: false, state: { lastError: "Unknown Channel" } });
  });

  it("can be cut off by a restart without losing the run", async () => {
    check = () => new Promise(() => {});
    service.add(job({}));
    await wait(MINUTE + SECOND);
    service.stop();
    failure = undefined;
    boot();
    await wait(SECOND);
    expect(delivered).toBe(1);
  });

  it("does not start the run when the bot stopped in the meantime, and keeps it for the next start", async () => {
    let connect = () => {};
    check = () => new Promise((resolve) => { connect = resolve; });
    failure = undefined;
    service.add(job({ payload: turn, deleteAfterRun: true }));
    await wait(MINUTE + SECOND);
    service.stop();
    connect();
    await wait(SECOND);
    expect(tries).toEqual([]);

    boot();
    await wait(SECOND);
    expect(delivered).toBe(1);
  });

  it("lets a run go that was done by hand in the meantime", async () => {
    let connect = () => {};
    check = () => new Promise((resolve) => { connect = resolve; });
    failure = undefined;
    const { id } = service.add(job({}));
    await wait(MINUTE + SECOND);
    const release = connect;
    check = async () => {};
    await service.forceRun(id);
    release();
    await wait(HOUR);
    expect(delivered).toBe(1);
  });
});

/** Starts the bot again with these jobs in jobs.json, which is not checked when it is read. */
function bootWith(jobs: object[]): void {
  service.stop();
  mkdirSync(join(dir, "cron"), { recursive: true });
  writeFileSync(join(dir, "cron", "jobs.json"), JSON.stringify({ version: 1, jobs }));
  boot();
}

describe("jobs left over from before retries existed", () => {
  it("switches off a one-shot job that failed and has no next run", () => {
    const old = { ...job({}), id: "old", createdAt: 0, updatedAt: 0, schedule: { type: "at", timestamp: DUE - HOUR } };
    bootWith([
      { ...old, id: "failed", state: { lastRunStatus: "error", lastError: "offline" } },
      { ...old, id: "done", state: { lastRunStatus: "ok" } },
    ]);
    expect(service.list().map((j) => [j.id, j.enabled])).toEqual([["failed", false], ["done", true]]);
  });
});

describe("a job without a usable channel id in jobs.json", () => {
  // An error that leaves the service stops the bot, and fails this test run.
  it.each([
    ["under another name", { channel: CHANNEL }],
    ["null", { channelId: null }],
    ["a number", { channelId: 123 }],
    ["blank", { channelId: " " }],
    ["not even an object", CHANNEL],
  ])("is recorded as a failed run, and other jobs still run: %s", async (_name, delivery) => {
    failure = undefined;
    bootWith([{ ...job({}), id: "broken", delivery }, { ...job({}), id: "fine" }]);
    await wait(2 * MINUTE);
    expect(delivered).toBe(1);
    expect(service.get("broken")).toMatchObject({ enabled: false, state: { lastRunStatus: "error" } });
    expect(service.get("broken")!.state.lastError).toMatch(/channelId/);
  });
});

describe("never twice", () => {
  it("does not start a job again while its run is still going", async () => {
    let finish = () => {};
    service.setSendToDiscord(() => { delivered++; return new Promise<void>((resolve) => { finish = resolve; }); });
    service.add(job({}));
    await wait(MINUTE);
    service.add(job({ name: "other", schedule: { type: "at", timestamp: DUE + HOUR } })); // re-arms the timer
    await wait(2 * MINUTE);
    expect(delivered).toBe(1);
    finish();
    await wait(MINUTE);
    expect(delivered).toBe(1);
  });

  it("drops a waiting retry after a successful /cron run", async () => {
    const { id } = service.add(job({}));
    await wait(MINUTE + SECOND);
    failure = undefined;
    await service.forceRun(id);
    await wait(HOUR);
    expect(delivered).toBe(1);
  });

  it("keeps a waiting retry after a failed /cron run", async () => {
    const { id } = service.add(job({}));
    await wait(MINUTE + SECOND);
    failure = forbidden;
    await service.forceRun(id);
    failure = undefined;
    await wait(HOUR);
    expect(delivered).toBe(1);
  });

  describe("during a /cron run that takes a second", () => {
    const slowly = (then: () => unknown) => async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, SECOND));
      await then();
    };

    /** Adds a job that fails once, and stops half a second before its next try. */
    async function beforeRetry(schedule: CronJobCreate["schedule"] = once): Promise<string> {
      const { id } = service.add(job({ schedule }));
      await wait(MINUTE + 29.5 * SECOND);
      expect(tries).toEqual([0]);
      failure = undefined;
      return id;
    }

    it.each([["one-shot", once], ["daily", daily]])("does not start the next try of a %s job", async (_name, schedule) => {
      const id = await beforeRetry(schedule);
      service.setSendToDiscord(slowly(run));
      void service.forceRun(id);
      await wait(HOUR);
      expect(delivered).toBe(1);
    });

    it("does not start the next try while the channel is checked", async () => {
      const id = await beforeRetry();
      let checks = 0;
      service.setCheckChannel(async () => (checks++ === 0 ? slowly(() => {})() : undefined));
      void service.forceRun(id);
      await wait(HOUR);
      expect(delivered).toBe(1);
    });

    it("does not start a run that falls due", async () => {
      failure = undefined;
      const { id } = service.add(job({}));
      await wait(59.5 * SECOND);
      service.setSendToDiscord(slowly(run));
      void service.forceRun(id);
      await wait(HOUR);
      expect(delivered).toBe(1);
    });

    it("starts the next try afterwards when that run failed", async () => {
      const id = await beforeRetry();
      service.setSendToDiscord(slowly(() => {
        service.setSendToDiscord(async () => void (await run()));
        throw forbidden();
      }));
      void service.forceRun(id);
      await wait(2 * SECOND);
      expect(delivered).toBe(1);
      expect(tries.map(Math.round)).toEqual([0, 31]);
    });

    it("does not start the next try after a restart that cut that run off", async () => {
      const id = await beforeRetry();
      service.setSendToDiscord(() => new Promise(() => {}));
      void service.forceRun(id);
      await wait(100);
      service.stop();
      boot();
      await wait(HOUR);
      expect(delivered).toBe(0);
      expect(only().enabled).toBe(false);
    });

    it("does not switch the job off when another one is added to jobs.json", async () => {
      const id = await beforeRetry();
      service.setSendToDiscord(slowly(() => { throw forbidden(); }));
      void service.forceRun(id);
      await wait(100);
      const path = join(dir, "cron", "jobs.json");
      const { jobs } = JSON.parse(readFileSync(path, "utf8"));
      const other = { ...job({ schedule: daily }), id: "other" };
      writeFileSync(path, JSON.stringify({ version: 1, jobs: [...jobs, other] }));
      utimesSync(path, new Date("2100-01-01"), new Date("2100-01-01")); // surely newer
      await wait(SECOND);
      expect(service.list().map((j) => [j.id, j.enabled])).toEqual([[id, true], ["other", true]]);
    });
  });

  it("refuses /cron run while the scheduled run is posting", async () => {
    service.setSendToDiscord(() => { delivered++; return new Promise(() => {}); });
    const { id } = service.add(job({}));
    await wait(MINUTE + SECOND);
    expect(await cron("run", id)).toMatch(/already running/);
    expect(delivered).toBe(1);
  });

  it("drops a waiting retry when the job is disabled, and keeps it when it is only renamed", async () => {
    const { id } = service.add(job({ schedule: daily }));
    await wait(MINUTE + SECOND);
    service.update(id, { name: "renamed", enabled: true });
    expect(only().state.nextRunAtMs).toBe(DUE + 30 * SECOND);
    service.update(id, { enabled: false });
    service.update(id, { enabled: true });
    expect(only().state).toMatchObject({ nextRunAtMs: DUE + 24 * HOUR });
    expect(only().state.retry).toBeUndefined();
  });
});

describe("a one-shot job that failed", () => {
  beforeEach(async () => {
    failure = forbidden;
    service.add(job({}));
    await wait(2 * MINUTE);
    failure = undefined;
  });

  it("runs again when it gets a new time", async () => {
    service.update(only().id, { schedule: { type: "at", timestamp: DUE + HOUR } });
    expect(only().enabled).toBe(true);
    await wait(HOUR);
    expect(delivered).toBe(1);
  });

  it("cannot be enabled without one", async () => {
    expect(await cron("enable", only().id)).toMatch(/time has passed/);
    expect(only().enabled).toBe(false);
  });
});

async function cron(sub: string, id?: string): Promise<string> {
  setCommandsCronService(service);
  const replies: { content?: string; embeds?: { toJSON(): { description?: string } }[] }[] = [];
  await handleInteraction({
    commandName: "cron", guildId: null, channelId: CHANNEL, user: { id: OPERATOR, tag: "someone" },
    options: { getSubcommand: () => sub, getString: () => id ?? null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: async (r: (typeof replies)[number]) => void replies.push(r),
    deferReply: async () => {},
    editReply: async (r: (typeof replies)[number]) => void replies.push(r),
  } as never);
  return replies[0]!.content ?? replies[0]!.embeds![0]!.toJSON().description!;
}

describe("/cron list", () => {
  it("says that a job is being tried again, and why", async () => {
    service.add(job({}));
    await wait(MINUTE + 40 * SECOND);
    const list = await cron("list");
    expect(list).toContain("🟢");
    expect(list).toContain(`Next: <t:${DUE / SECOND + 90}:R>`);
    expect(list).toMatch(/tried 2 times.*ENOTFOUND/);
  });

  it("shows a one-shot job that failed as switched off, with the reason", async () => {
    failure = forbidden;
    service.add(job({ deleteAfterRun: true }));
    await wait(2 * MINUTE);
    const list = await cron("list");
    expect(list).toContain("🔴");
    expect(list).toMatch(/❌ Failed.*Missing Permissions/);
  });

  it("adds nothing to a job that is fine", async () => {
    failure = undefined;
    service.add(job({ schedule: daily }));
    expect(await cron("list")).not.toMatch(/❌|⚠️/);
    await wait(2 * MINUTE);
    expect(await cron("list")).not.toMatch(/❌|⚠️/);
  });
});
