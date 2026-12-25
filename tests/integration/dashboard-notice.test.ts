import { readFileSync } from "node:fs";
// What the owner of an updated install hears about the dashboard that is gone.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { noticeRemovedDashboard } from "../../src/bot/dashboard-notice.js";
import { getDb, initDb } from "../../src/db/index.js";
import { getRecentLogs } from "../../src/logging/queries.js";
import { resetAppConfigCache } from "../../src/shared/config.js";

const OPERATOR = "100000000000000001";
const ALL = { GATEWAY_PORT: "3000", GATEWAY_HOST: "0.0.0.0", GATEWAY_PUBLIC_URL: "https://bot.example", GATEWAY_TOKEN: "" };

const send = vi.fn(async (_text: string) => {});
const fetchUser = vi.fn(async (_id: string) => ({ send }));
const boot = (env: Record<string, string>) => noticeRemovedDashboard({ users: { fetch: fetchUser } } as never, env);
const setOperator = (id: string) => { vi.stubEnv("OPERATOR_USER_ID", id); resetAppConfigCache(); };
const warnings = () => getRecentLogs({ sinceMs: 60_000, limit: 50, all: true }).filter((row) => row.level === "warn").map((row) => row.message);

beforeAll(() => { initDb(); });
beforeEach(() => {
  setOperator(OPERATOR);
  for (const method of ["warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  getDb().exec("DELETE FROM config; DELETE FROM application_log");
  send.mockReset();
  fetchUser.mockClear();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("an install that still has dashboard settings", () => {
  it("gets one message that says what replaces it and what to do with each setting", async () => {
    await boot(ALL);
    expect(fetchUser).toHaveBeenCalledWith(OPERATOR);
    const text = send.mock.calls[0][0];
    for (const command of ["/logs", "/soul", "/config", "/skills"]) expect(text).toContain(command);
    expect(text).toContain("rename `GATEWAY_PORT` to `BROWSER_VIEW_PORT`");
    expect(text).toContain("rename `GATEWAY_HOST` to `BROWSER_VIEW_HOST`");
    expect(text).toContain("rename `GATEWAY_PUBLIC_URL` to `BROWSER_VIEW_URL`");
    expect(text).toContain("remove `GATEWAY_TOKEN`");
    expect(text.length).toBeLessThanOrEqual(2000);

    await boot(ALL);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gets the warning in /logs on every start, whole and without the values", async () => {
    await boot({ ...ALL, GATEWAY_TOKEN: "not-for-the-log" });
    await boot(ALL);
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toMatch(/dashboard.*GATEWAY_PORT.*GATEWAY_TOKEN/);
    // /logs cuts a line at 300 characters.
    expect(warnings()[0].length).toBeLessThan(300);
    expect(warnings().join()).not.toMatch(/not-for-the-log|bot\.example/);
  });

  it("is told to remove a setting whose new name is already in use", async () => {
    await boot({ GATEWAY_PORT: "3000", BROWSER_VIEW_PORT: "4000" });
    expect(send.mock.calls[0][0]).toContain("remove `GATEWAY_PORT`");
    expect(send.mock.calls[0][0]).not.toContain("GATEWAY_TOKEN");
  });

  it("starts anyway when the message cannot be sent, and tries again next time", async () => {
    send.mockRejectedValueOnce(new Error("Cannot send messages to this user"));
    await boot(ALL);
    expect(warnings().join()).toContain("Cannot send messages to this user");
    setOperator("");
    await boot(ALL);
    expect(send).toHaveBeenCalledTimes(1);
    setOperator(OPERATOR);
    await boot(ALL);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it("an install without them hears nothing", async () => {
  await boot({ BROWSER_VIEW_PORT: "4000", GATEWAY_INTERFACE: "eth0" });
  expect(send).not.toHaveBeenCalled();
  expect(warnings()).toEqual([]);
});

// index.ts starts a real bot when it is imported, so this reads it instead (as daemon-wiring.test.ts does).
it("the bot sends the notice at start without waiting for it, and says when the live view is not running", () => {
  const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  expect(index).toMatch(/^\s*void noticeRemovedDashboard\(client\);/m);
  expect(index).toMatch(/await browserView\.started/);
});
