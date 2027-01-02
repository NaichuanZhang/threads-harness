// Conversations and keys are nobody else's business on a machine with other users, and a key never gets into the log.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initDb } from "../../src/db/index.js";
import { DATA_DIR, SKILLS_DIR } from "../../src/shared/paths.js";
import { openFileWarnings } from "../../src/shared/private-files.js";

const modeOf = (file: string): number => statSync(file).mode & 0o777;
let folder: string;
beforeEach(() => void (folder = mkdtempSync(path.join(tmpdir(), "harness-private-"))));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(folder, { recursive: true, force: true });
});

it("keeps the database and the files beside it from other users, also one that was open to them", () => {
  initDb();
  const files = ["", "-wal", "-shm"].map((end) => path.join(DATA_DIR, `discordclaw.db${end}`)).filter(existsSync);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(modeOf(file).toString(8), file).toBe("600");
});

it("says which files with keys every user can read", () => {
  const [open, closed] = [path.join(folder, ".env"), path.join(folder, "auth.json")];
  for (const file of [open, closed]) writeFileSync(file, "KEY=fake");
  chmodSync(open, 0o644);
  chmodSync(closed, 0o640);
  const warnings = openFileWarnings([open, closed, path.join(folder, "none")]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("chmod 600");

  const closedFolder = path.join(folder, "closed");
  mkdirSync(closedFolder);
  writeFileSync(path.join(closedFolder, ".env"), "KEY=fake");
  chmodSync(closedFolder, 0o000);
  expect(openFileWarnings([path.join(closedFolder, ".env")])).toEqual([]); // it must not end the start
  chmodSync(closedFolder, 0o700);
});

describe("the key of mem9", () => {
  const KEY = "fake-mem9-key/with a space";
  const auth = path.join(SKILLS_DIR, "mem9", "auth.json");
  const load = async (content: string) => {
    mkdirSync(path.dirname(auth), { recursive: true });
    writeFileSync(auth, content);
    vi.resetModules();
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => void logged.push(args.map((one) => (one instanceof Error ? `${one.stack}` : String(one))).join(" ")));
    return { mem9: await import("../../src/memory/mem9.js"), logged };
  };
  afterEach(() => rmSync(path.dirname(auth), { recursive: true, force: true }));

  it("is not in the log when its file is broken", async () => {
    const { mem9, logged } = await load(`{"api_key": ${KEY}`);
    expect(mem9.isMem9Enabled()).toBe(false);
    expect(logged.join()).toContain("auth.json cannot be read");
    expect(logged.join()).not.toContain("fake-mem9");
  });

  it("is not in the log when a request fails and quotes the address", async () => {
    const { mem9, logged } = await load(JSON.stringify({ api_key: KEY, base_url: "not an address" }));
    await mem9.searchMem9("x");
    await mem9.storeMem9("x");
    await mem9.updateMem9("1", "x");
    await mem9.deleteMem9("1");
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed", { cause: new Error(`no way to ${encodeURIComponent(KEY)}`) }); });
    await mem9.searchMem9("x");
    expect(logged).toHaveLength(5);
    expect(logged.join()).not.toContain("fake-mem9");
    expect(logged[4]).toContain("fetch failed: no way to …");
  });
});
