import { describe, expect, it } from "vitest";
import { parseCronJobCreate, parseCronJobPatch } from "../../src/cron/validate.js";

const job = {
  name: "daily summary",
  enabled: true,
  schedule: { type: "cron", expression: "0 9 * * *" },
  payload: { kind: "agentTurn", message: "Summarise yesterday" },
  delivery: { channelId: "100000000000000001" },
};

describe("parseCronJobCreate", () => {
  it("accepts a usable job, and refuses a wrong shape or an unusable schedule", () => {
    expect(parseCronJobCreate(job)).toEqual(job);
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
