// ---------------------------------------------------------------------------
// start.sh stops the bot that is already running from this checkout. It used to
// pick processes by name alone, so it also killed any other app started as
// `node dist/index.js` or `tsx src/index.ts`. Real processes, because the
// question is which ones survive.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/stop-existing.sh");

const STAY_UP = "setInterval(() => {}, 1000); console.log('ready');";
const IGNORE_SIGTERM = `process.on("SIGTERM", () => {}); ${STAY_UP}`;

const children: ChildProcess[] = [];
let dir: string;

/** Start `node <args>` in `cwd` and wait until it runs. */
async function run(cwd: string, ...args: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`node ${args.join(" ")} exited with ${code}`)));
  });
  return child;
}

/** A folder that looks like a Node app. `tsx` is a stand-in that only has the name. */
function makeApp(path: string): string {
  mkdirSync(join(path, "dist"), { recursive: true });
  for (const file of ["tsx", "server.js", "dist/index.js"]) writeFileSync(join(path, file), STAY_UP);
  return path;
}

const signalOf = async (child: ChildProcess): Promise<NodeJS.Signals | null> => {
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 200)),
    ]);
  }
  return child.signalCode;
};

describe("scripts/stop-existing.sh", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "stop-existing-"));
  });

  afterAll(() => {
    for (const child of children) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops this checkout's bot and daemon, and nothing else", async () => {
    const repo = makeApp(join(dir, "repo"));
    writeFileSync(join(repo, "stubborn-tsx"), IGNORE_SIGTERM);
    const other = makeApp(join(dir, "repo-other"));
    const inside = makeApp(join(repo, "data/sessions/1"));
    symlinkSync(repo, join(dir, "link"));

    const [bot, daemon, built, stubborn, ...bystanders] = await Promise.all([
      run(repo, "./tsx", "src/index.ts"),
      run(repo, "./tsx", "src/daemon/index.ts"),
      run(repo, "dist/index.js"),
      run(repo, "./stubborn-tsx", "src/index.ts"),
      run(other, "dist/index.js"),
      run(other, "./tsx", "src/index.ts"),
      run(inside, "dist/index.js"),
      run(repo, "server.js"),
      // An MCP server that an agent started from the checkout.
      run(repo, join(other, "dist/index.js")),
    ]);

    // Through a symlink: the folder has to match, not the way it is written.
    execFileSync("bash", [SCRIPT, join(dir, "link")], { stdio: "pipe" });

    expect(await Promise.all([bot, daemon, built].map(signalOf))).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
    expect(await signalOf(stubborn)).toBe("SIGKILL");
    expect(await Promise.all(bystanders.map(signalOf))).toEqual([null, null, null, null, null]);
  }, 20_000);

  it("succeeds when nothing is running", () => {
    const empty = makeApp(join(dir, "empty"));
    expect(execFileSync("bash", [SCRIPT, empty], { encoding: "utf8" })).toBe("");
  });

  it("is what start.sh uses", () => {
    const start = readFileSync(join(ROOT, "start.sh"), "utf8");
    expect(start).toContain("scripts/stop-existing.sh");
    expect(start).not.toMatch(/\bps aux\b|\bkill\b/);
  });
});
