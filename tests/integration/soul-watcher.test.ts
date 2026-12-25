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

function replace(text: string): void {
  writeFileSync(join(dir, "SOUL.md.tmp"), text);
  renameSync(join(dir, "SOUL.md.tmp"), file);
}

beforeAll(async () => {
  writeFileSync(file, "first");
  await initSoul();
});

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
    writeFileSync(target, "linked");
    rmSync(file);
    symlinkSync(target, file);
    await initSoul();
    await pause(1_000); // the new link may still cause a reload
  });

  it("reloads when the target is written in place or replaced", async () => {
    expect(getSoul()).toBe("linked");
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
    writeFileSync(other, "other, second");
    await reloaded("other, second");
  });

  it("reloads when the link is replaced by a file", async () => {
    replace("a file again");
    await reloaded("a file again");
    replace("and again");
    await reloaded("and again");
  });
});
