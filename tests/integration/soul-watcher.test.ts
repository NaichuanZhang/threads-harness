// SOUL.md must keep reloading however it is saved: many editors and tools write
// a new file and rename it over the old one.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "soul-"));
const file = join(dir, "SOUL.md");
vi.stubEnv("DISCORDCLAW_DATA_DIR", dir);
const { getSoul, initSoul, stopSoulWatcher } = await import("../../src/soul/soul.js");

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reloaded = (text: string) => vi.waitFor(() => expect(getSoul()).toBe(text), { timeout: 5_000 });

/** Save until it is seen: on a busy Mac a new watcher can miss the first changes. */
const savedUntilReloaded = (save: (text: string) => void, text: string) =>
  vi.waitFor(
    () => {
      if (getSoul() === text) return;
      save(text);
      throw new Error("the watcher has not seen a save yet");
    },
    { timeout: 20_000, interval: 1_000 }, // longer than the debounce, which each save restarts
  );

function replace(text: string): void {
  writeFileSync(join(dir, "SOUL.md.tmp"), text);
  renameSync(join(dir, "SOUL.md.tmp"), file);
}

beforeAll(async () => {
  writeFileSync(file, "new");
  await initSoul();
  await savedUntilReloaded((text) => writeFileSync(file, text), "first");
}, 30_000);

afterAll(() => {
  stopSoulWatcher();
  rmSync(dir, { recursive: true, force: true });
});

describe("soul watcher", () => {
  it("reloads after every save that replaces the file", async () => {
    replace("second");
    await reloaded("second");
    replace("third");
    await reloaded("third");
  });

  it("still reloads a file that is written in place", async () => {
    writeFileSync(file, "fourth");
    await reloaded("fourth");
  });

  it("keeps the last text while the file is missing during a save", async () => {
    rmSync(file);
    await pause(1_000); // longer than the debounce, so the reload finds nothing
    expect(getSoul()).toBe("fourth");
    writeFileSync(file, "fifth");
    await reloaded("fifth");
  });

  it("does not reload for the other files in the folder", async () => {
    await pause(1_000); // let the last save settle
    const log = vi.spyOn(console, "log");
    writeFileSync(join(dir, "MEMORY.md"), "x");
    await pause(1_000);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("soul watcher with a SOUL.md that links to another folder", () => {
  const target = join(dir, "dotfiles", "my-soul.md");

  beforeAll(async () => {
    stopSoulWatcher();
    mkdirSync(join(dir, "dotfiles"));
    writeFileSync(target, "new");
    rmSync(file);
    symlinkSync(target, file);
    await initSoul();
    await savedUntilReloaded((text) => writeFileSync(target, text), "linked");
  }, 30_000);

  it("reloads when the target is written in place or replaced", async () => {
    writeFileSync(target, "linked, second");
    await reloaded("linked, second");
    writeFileSync(`${target}.tmp`, "linked, third");
    renameSync(`${target}.tmp`, target);
    await reloaded("linked, third");
  });

  it("follows the link when it gets another target", async () => {
    const other = join(dir, "dotfiles", "other-soul.md");
    writeFileSync(other, "other");
    symlinkSync(other, join(dir, "new-link"));
    renameSync(join(dir, "new-link"), file);
    await reloaded("other");
    // The watcher for the new target has only just started.
    await savedUntilReloaded((text) => writeFileSync(other, text), "other, second");
  });

  it("reloads when the link is replaced by a file", async () => {
    replace("a file again");
    await reloaded("a file again");
    // The watcher for the old target was just closed, and on a Mac that restarts this one.
    await savedUntilReloaded(replace, "and again");
  });
});
