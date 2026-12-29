import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAppConfig, parseAppConfig, resetAppConfigCache } from "../../src/shared/config.js";

const A = "100000000000000001";
const B = "100000000000000002";

describe("parseAppConfig", () => {
  it("accepts an empty config and the shipped example", () => {
    expect(parseAppConfig({}).discord).toEqual({
      operatorUserId: "",
      allowedUserIds: [],
      mentionOnlyGuildIds: [],
      guestThreads: [],
      guestServers: [],
    });
    const example = readFileSync(new URL("../../config.example.json", import.meta.url), "utf8");
    expect(parseAppConfig(JSON.parse(example)).discord.operatorUserId).toBe(A);
  });

  it("keeps threads on different model servers apart unless told otherwise", () => {
    expect(parseAppConfig({}).shareThreadsAcrossModels).toBe(false);
    expect(parseAppConfig({ shareThreadsAcrossModels: true }).shareThreadsAcrossModels).toBe(true);
    expect(() => parseAppConfig({ shareThreadsAcrossModels: "yes" })).toThrow();
  });

  it("rejects ids written as numbers, and typos in keys", () => {
    expect(() => parseAppConfig({ discord: { operatorUserId: 12345 } })).toThrow();
    expect(() => parseAppConfig({ discord: { operatorId: A } })).toThrow();
  });

  it("still loads a file that has settings of removed features", () => {
    const old = {
      discord: { operatorUserId: A, channels: { deploy: A, reflection: "" } },
      github: { repoUrl: "https://github.com/your-name/your-fork.git" },
    };
    expect(parseAppConfig(old).discord.operatorUserId).toBe(A);
    expect(old.discord.channels.deploy).toBe(A);
  });

  it("lets env override the file, dropping entries that are not ids", () => {
    const file = { discord: { operatorUserId: A, allowedUserIds: [A] } };
    const c = parseAppConfig(file, { ALLOWED_USER_IDS: `abc, 123, *, ${B}`, OPERATOR_USER_ID: "junk" });
    expect(c.discord.allowedUserIds).toEqual([B]);
    expect(c.discord.operatorUserId).toBe(A);
  });
});

describe("getAppConfig", () => {
  let dir: string;
  let file: string;
  const operator = () => getAppConfig().discord.operatorUserId;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dc-config-"));
    file = join(dir, "config.json");
    vi.stubEnv("DISCORDCLAW_CONFIG", file);
    vi.spyOn(console, "error").mockImplementation(() => {});
    resetAppConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetAppConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed and loudly when the file is missing or broken at boot", () => {
    expect(operator()).toBe("");
    expect(console.error).toHaveBeenCalled();
    resetAppConfigCache();
    writeFileSync(file, "{ not json");
    expect(operator()).toBe("");
  });

  it("picks up edits, and keeps the last good config on a bad edit or a deleted file", () => {
    writeFileSync(file, JSON.stringify({ discord: { operatorUserId: A } }));
    expect(operator()).toBe(A);
    writeFileSync(file, JSON.stringify({ discord: { operatorUserId: B }, localLlm: {} }));
    expect(operator()).toBe(B);
    writeFileSync(file, "{ broken");
    expect(operator()).toBe(B);
    unlinkSync(file);
    expect(operator()).toBe(B);
  });
});
