// ---------------------------------------------------------------------------
// How the daemon and the bot end, with real processes: the real daemon with a
// stand-in for its bot, and the real bot without Discord.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const OFFLINE_DISCORD = pathToFileURL(join(ROOT, "tests/fixtures/offline-discord.mjs")).href;

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "stop-restart-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function until(what: string, cond: () => boolean, output = () => ""): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. Output:\n${output()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Run a TypeScript entry point with none of this shell's settings. */
function run(args: string[], cwd: string, env: Record<string, string>): { child: ChildProcess; output: () => string } {
  const child = spawn(process.execPath, ["--import", TSX, ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: cwd, DISCORDCLAW_DATA_DIR: join(cwd, "data"), ...env },
  });
  cleanup.push(() => child.kill("SIGKILL"));
  let output = "";
  child.stdout!.on("data", (d: Buffer) => (output += d));
  child.stderr!.on("data", (d: Buffer) => (output += d));
  return { child, output: () => output };
}

/** The real daemon, with `bot` in place of src/index.ts. The bot must write its pid to bot.pid. */
async function startDaemon(bot: string, cli = ""): Promise<{ root: string; daemon: ChildProcess; botPid: () => number }> {
  const root = tempDir();
  mkdirSync(join(root, "data"));
  cpSync(join(ROOT, "src/daemon"), join(root, "src/daemon"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "package.json"), '{ "type": "module" }');
  writeFileSync(join(root, "src/index.ts"), bot);
  writeFileSync(join(root, "cli.js"), cli);

  const { child, output } = run(["src/daemon/index.ts"], root, {});
  const botPid = () => Number(existsSync(join(root, "bot.pid")) && readFileSync(join(root, "bot.pid"), "utf8"));
  cleanup.push(() => botPid() && kill(botPid()));
  await until("the bot", () => botPid() > 0, output);
  return { root, daemon: child, botPid };
}

/** What closing the window does. Resolves with how the process ended. */
async function closeTerminal(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  child.stdout!.destroy();
  child.stderr!.destroy();
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  child.kill("SIGHUP");
  return ended;
}

// It sends SIGHUP and takes the terminal away, so every later write fails too.
// The daemon did not handle SIGHUP: it died at once, and the bot, which has its
// own process group, ran on with nothing watching it.
describe("closing the terminal window", () => {
  it("the daemon stops its bot, then ends", async () => {
    const { root, daemon, botPid } = await startDaemon(`
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        console.log("stopping");
        setTimeout(() => { writeFileSync("stopped", ""); process.exit(0); }, 300);
      });
      setTimeout(() => process.exit(0), 60_000);
      writeFileSync("bot.pid", String(process.pid));
    `);

    expect(await closeTerminal(daemon)).toEqual({ code: 0, signal: null });
    expect(existsSync(join(root, "stopped")), "the bot shut down by itself").toBe(true);
    expect(alive(botPid())).toBe(false);
  });

  it("the bot shuts down by itself (npm run dev)", async () => {
    const dir = tempDir();
    const { child, output } = run(["--import", OFFLINE_DISCORD, join(ROOT, "src/index.ts")], dir, {
      DISCORDCLAW_CONFIG: join(dir, "none.json"),
      DISCORD_BOT_TOKEN: "stand-in",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    });
    await until("the bot", () => output().includes("Bot online"), output);
    await new Promise((r) => setTimeout(r, 200)); // it listens for signals right after that line

    expect(await closeTerminal(child)).toEqual({ code: 0, signal: null });
  });
});

// It went on after the signal, and from then on it took no message: it thought it was ending.
it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("the bot ends when it gets a %s while it starts", async (signal) => {
  const dir = tempDir();
  const { child, output } = run(["--import", OFFLINE_DISCORD, join(ROOT, "src/index.ts")], dir, {
    DISCORDCLAW_CONFIG: join(dir, "none.json"),
    DISCORD_BOT_TOKEN: "stand-in",
    DISCORD_DOES_NOT_ANSWER: "1",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  });
  await until("the bot to connect", () => output().includes("Connecting to Discord"), output);
  child.kill(signal);
  await until("its end", () => child.exitCode !== null, output);
  expect(child.exitCode).toBe(0);
});

// When the bot has exited, the CLI of each session is still in its process group,
// stopping the commands it started. They have groups of their own, so killing the
// CLI right away, as the daemon did, left every one of them running.
describe("restarting", () => {
  it("the sessions get to stop their commands before the next bot starts", async () => {
    const { root } = await startDaemon(
      `
      import { spawn } from "node:child_process";
      import { existsSync, writeFileSync } from "node:fs";
      setTimeout(() => process.exit(0), 60_000);
      if (existsSync("command.pid")) {
        writeFileSync("bot.pid", String(process.pid)); // the next bot
      } else {
        const cli = spawn(process.execPath, ["cli.js"], { stdio: "ignore" });
        setInterval(() => {
          if (!existsSync("command.pid")) return;
          cli.kill("SIGTERM"); // the SDK does this when the bot exits
          process.exit(100); // what /restart does
        }, 50);
      }
      `,
      `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const command = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
      command.on("exit", () => process.exit(0));
      process.on("SIGTERM", () => setTimeout(() => command.kill("SIGKILL"), 500));
      setTimeout(() => process.exit(0), 60_000);
      writeFileSync("command.pid", String(command.pid));
      `,
    );

    const command = Number(readFileSync(join(root, "command.pid"), "utf8"));
    cleanup.push(() => alive(command) && kill(command));
    expect(alive(command)).toBe(false);
  });
});
