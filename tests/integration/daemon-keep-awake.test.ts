// A Mac that goes to sleep takes the bot offline. The daemon holds off idle
// sleep with macOS's caffeinate, played here by a small script.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepAwake } from "../../src/daemon/keep-awake.js";

let dir: string;
let logged: string[];
const log = (line: string) => void logged.push(line);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keep-awake-"));
  logged = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function standIn(script: string): string {
  const command = join(dir, "caffeinate");
  writeFileSync(command, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return command;
}

async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("keepAwake", () => {
  it("on macOS, blocks sleep on AC power for as long as this process lives", async () => {
    const seen = join(dir, "args");
    keepAwake(log, { platform: "darwin", command: standIn(`echo "$@" > "${seen}.tmp"; mv "${seen}.tmp" "${seen}"`) });
    await until(() => existsSync(seen));
    expect(readFileSync(seen, "utf8").trim()).toBe(`-s -w ${process.pid}`);
    expect(logged).toEqual([]);
  });

  it("does nothing on other systems", async () => {
    keepAwake(log, { platform: "linux", command: join(dir, "missing") });
    await new Promise((r) => setTimeout(r, 100));
    expect(logged).toEqual([]);
  });

  it("only logs when caffeinate is missing or fails", async () => {
    keepAwake(log, { platform: "darwin", command: join(dir, "missing") });
    await until(() => logged.length === 1);
    expect(logged[0]).toMatch(/may go to sleep.*ENOENT/);

    keepAwake(log, { platform: "darwin", command: standIn("exit 3") });
    await until(() => logged.length === 2);
    expect(logged[1]).toMatch(/may go to sleep.*3/);
  });
});
