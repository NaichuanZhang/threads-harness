import { describe, expect, it } from "vitest";
import { parseCronJobCreate, parseCronJobPatch } from "../../src/cron/validate.js";
import { buildCronJob } from "../../src/gateway/ui/cron-job.js";

const form = {
  name: "daily summary",
  scheduleType: "cron",
  schedule: "0 9 * * *",
  message: "Summarise yesterday",
  channelId: "100000000000000001",
};

describe("dashboard New Job form", () => {
  it.each([
    ["cron", "0 9 * * *", { type: "cron", expression: "0 9 * * *" }],
    ["every", "30m", { type: "every", intervalMs: 1_800_000 }],
    ["every", "2 H", { type: "every", intervalMs: 7_200_000 }],
  ])("builds a job the server accepts (%s %s)", (scheduleType, schedule, expected) => {
    const job = parseCronJobCreate(buildCronJob({ ...form, scheduleType, schedule }));
    expect(job).toMatchObject({
      enabled: true,
      schedule: expected,
      payload: { kind: "agentTurn", message: form.message },
      delivery: { channelId: form.channelId },
    });
  });

  it("reads a one-off time in the browser's time zone", () => {
    const soon = new Date(Date.now() + 3_600_000);
    soon.setSeconds(0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    const local = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())}T${pad(soon.getHours())}:${pad(soon.getMinutes())}`;
    const job = buildCronJob({ ...form, scheduleType: "at", schedule: local });
    expect(job.schedule).toEqual({ type: "at", timestamp: soon.getTime() });
  });

  it.each([
    [{ name: " " }, /name/],
    [{ message: "" }, /message/],
    [{ channelId: "general" }, /channel/],
    [{ scheduleType: "every", schedule: "soon" }, /interval/],
    [{ scheduleType: "every", schedule: "0m" }, /interval/],
    [{ scheduleType: "at", schedule: "2020-01-01T09:00" }, /future/],
    [{ schedule: "" }, /cron expression/],
  ])("explains what is wrong with %o", (change, message) => {
    expect(() => buildCronJob({ ...form, ...change })).toThrow(message);
  });
});

describe("parseCronJobCreate", () => {
  const job = buildCronJob(form);

  it("refuses the shape the form used to send, and unusable schedules", () => {
    expect(() => parseCronJobCreate({ name: "x", scheduleType: "cron", schedule: "0 9 * * *", message: "hi" })).toThrow(/Invalid cron job/);
    expect(() => parseCronJobCreate({ ...job, schedule: { type: "cron", expression: "not cron" } })).toThrow(/cron expression/);
    expect(() => parseCronJobCreate({ ...job, schedule: { type: "cron", expression: "0 9 * * *", tz: "Mars/Base" } })).toThrow(/time zone/);
    expect(() => parseCronJobCreate({ ...job, schedule: { type: "every", intervalMs: 0 } })).toThrow();
    const hourAgo = Date.now() - 3_600_000;
    const inSeconds = Math.floor(Date.now() / 1000) + 3_600;
    for (const timestamp of [hourAgo, inSeconds]) {
      expect(() => parseCronJobCreate({ ...job, schedule: { type: "at", timestamp } })).toThrow(/future/);
    }
    expect(parseCronJobCreate({ ...job, schedule: { type: "at", timestamp: Date.now() + 60_000 } })).toBeDefined();
  });

  it("enables a job that does not say, and keeps its other fields", () => {
    const { enabled: _enabled, ...rest } = job;
    expect(parseCronJobCreate({ ...rest, deleteAfterRun: true, timeoutMs: 5 })).toMatchObject({
      enabled: true,
      deleteAfterRun: true,
      timeoutMs: 5,
    });
  });
});

describe("parseCronJobPatch", () => {
  it("passes on exactly what was sent", () => {
    // Not `enabled: true`: renaming a disabled job must not switch it on.
    expect(parseCronJobPatch({ name: "new" })).toEqual({ name: "new" });
    expect(parseCronJobPatch({ enabled: false })).toEqual({ enabled: false });
    expect(parseCronJobPatch({})).toEqual({});
  });

  it("refuses a change that would break the job", () => {
    for (const patch of [
      { schedule: null },
      { schedule: { type: "cron", expression: "not cron" } },
      { schedule: { type: "at", timestamp: 1 } },
      { payload: { kind: "agentTurn" } },
      { name: "" },
    ]) {
      expect(() => parseCronJobPatch(patch), JSON.stringify(patch)).toThrow(/Invalid cron job change/);
    }
  });

  it("does not let a change replace the id or the run state", () => {
    expect(parseCronJobPatch({ enabled: true, id: "other", state: {} })).toEqual({ enabled: true });
  });
});
