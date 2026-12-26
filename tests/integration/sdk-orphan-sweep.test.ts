// ---------------------------------------------------------------------------
// Boot-time orphan sweep
//
// What went wrong:
//
//   [sdk] swept orphan SDK process 1001: …/claude --output-format stream-json …
//   [sdk] swept orphan SDK process 1002: /usr/bin/zsh -c source …/shell-snapshots/…
//   [sdk] session error for 100000000000000001: Claude Code process exited with code 143
//
// The sweep looked at "claude processes whose cwd is under the workspace" and
// SIGTERMed all of them. That is right for the leftovers of a dead bot, and
// wrong for a bot that is *alive*: a second instance booting next to a running
// one (the daemon respawning while an unsupervised bot still held the port)
// killed the running bot's live sessions — which the running bot then reported,
// correctly, as a session error.
//
// An orphan is a process with no live bot above it. So the question the sweep
// must ask is not "is this a claude under the workspace" but "who is its
// parent chain".
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findOrphans,
  linuxProcSource,
  macProcSource,
  parseProcStat,
  systemProcSource,
  type ProcInfo,
  type ProcSource,
} from "../../src/sdk/orphan-sweep.js";
import { workspaceMark } from "../../src/sdk/session-dirs.js";
import { SDK_WORKSPACE_DIR, ensureSdkDirs, sweepOrphanSdkProcesses } from "../../src/sdk/session.js";

const WORKSPACE = "/home/bot/repo/data/sdk/workspace";
const SESSION_CWD = `${WORKSPACE}/sessions/100000000000000001`;
const SELF = 5000;

const CLAUDE_CMD =
  "/home/bot/repo/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude --output-format stream-json --verbose";
const BOT_CMD =
  "/usr/bin/node --require /home/bot/repo/node_modules/tsx/dist/preflight.cjs --import file:///home/bot/repo/node_modules/tsx/dist/loader.mjs src/index.ts";
const DAEMON_CMD =
  "/usr/bin/node --require /home/bot/repo/node_modules/tsx/dist/preflight.cjs --import file:///home/bot/repo/node_modules/tsx/dist/loader.mjs src/daemon/index.ts";
const SHELL_CMD = "/usr/bin/zsh -c source /home/bot/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'ls'";

type Row = Omit<ProcInfo, "leader"> & { leader?: boolean };

function table(rows: Record<number, Row>): ProcSource {
  return {
    pids: () => Object.keys(rows).map(Number),
    read: (pid) => (rows[pid] ? { leader: false, ...rows[pid] } : null),
  };
}

const init: Row = { ppid: 0, cwd: "/", cmdline: "/sbin/init" };

function sweptPids(rows: Record<number, Row>, mark?: string): number[] {
  return findOrphans(table(rows), { workspaceDir: WORKSPACE, selfPid: SELF, mark })
    .sweep.map((p) => p.pid)
    .sort((a, b) => a - b);
}

describe("sdk orphan sweep: who gets killed", () => {
  it("sweeps the leftovers of a dead bot (reparented to init)", () => {
    const swept = sweptPids({
      1: init,
      200: { ppid: 1, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
      201: { ppid: 200, cwd: SESSION_CWD, cmdline: SHELL_CMD },
      [SELF]: { ppid: 1, cwd: "/home/bot/repo", cmdline: BOT_CMD },
    });
    expect(swept).toEqual([200, 201]);
  });

  it("REGRESSION: leaves a live bot's sessions alone (the exit-143 incident)", () => {
    const plan = findOrphans(
      table({
        1: init,
        // The unsupervised-but-running bot and its live session + that
        // session's Bash tool shell:
        100: { ppid: 1, cwd: "/home/bot/repo", cmdline: "sh -c tsx src/index.ts" },
        101: { ppid: 100, cwd: "/home/bot/repo", cmdline: "node /home/bot/repo/node_modules/.bin/tsx src/index.ts" },
        102: { ppid: 101, cwd: "/home/bot/repo", cmdline: BOT_CMD },
        200: { ppid: 102, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
        201: { ppid: 200, cwd: SESSION_CWD, cmdline: SHELL_CMD },
        // …and this is the doomed second instance doing the sweeping:
        [SELF]: { ppid: 1, cwd: "/home/bot/repo", cmdline: BOT_CMD },
      }),
      { workspaceDir: WORKSPACE, selfPid: SELF },
    );

    expect(plan.sweep).toEqual([]);
    // It says whose they are, so the log can explain why nothing was swept.
    expect(plan.kept.map((k) => [k.pid, k.ownerPid]).sort()).toEqual([
      [200, 102],
      [201, 102],
    ]);
  });

  it("a process only counts as protected through a *bot* ancestor, not just any live parent", () => {
    // A claude whose parent is some unrelated live process (not a bot) is
    // still an orphan of ours: nothing is going to supervise it.
    const swept = sweptPids({
      1: init,
      300: { ppid: 1, cwd: "/home/bot", cmdline: "/lib/systemd/systemd --user" },
      301: { ppid: 300, cwd: SESSION_CWD, cmdline: CLAUDE_CMD }, // subreaper-adopted
    });
    expect(swept).toEqual([301]);
  });

  it("when the bot is PID 1 (a container), its own children are still its own", () => {
    // In a sandbox container the bot can be PID 1, so "reparented to init" and
    // "child of the bot" look identical. Our own children must never be swept.
    const plan = findOrphans(
      table({
        1: { ppid: 0, cwd: "/home/bot/repo", cmdline: BOT_CMD },
        200: { ppid: 1, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
      }),
      { workspaceDir: WORKSPACE, selfPid: 1 },
    );
    expect(plan.sweep).toEqual([]);
    expect(plan.kept.map((k) => [k.pid, k.ownerPid])).toEqual([[200, 1]]);
  });

  it("never sweeps its own descendants or itself", () => {
    const swept = sweptPids({
      1: init,
      [SELF]: { ppid: 1, cwd: SESSION_CWD, cmdline: CLAUDE_CMD }, // even if its own cmdline looked like claude
      400: { ppid: SELF, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
      401: { ppid: 400, cwd: SESSION_CWD, cmdline: SHELL_CMD },
    });
    expect(swept).toEqual([]);
  });

  it("ignores processes outside the workspace, including a lookalike sibling directory", () => {
    const swept = sweptPids({
      1: init,
      500: { ppid: 1, cwd: "/home/bot/repo", cmdline: CLAUDE_CMD }, // a developer's own claude in the repo root
      501: { ppid: 1, cwd: `${WORKSPACE}-old/sessions/1`, cmdline: CLAUDE_CMD }, // prefix, not a child
      502: { ppid: 1, cwd: "/tmp", cmdline: CLAUDE_CMD },
      503: { ppid: 1, cwd: null, cmdline: CLAUDE_CMD }, // cwd unreadable
    });
    expect(swept).toEqual([]);
  });

  it("ignores workspace processes that are not Claude", () => {
    const swept = sweptPids({
      1: init,
      600: { ppid: 1, cwd: SESSION_CWD, cmdline: "/usr/bin/python3 script.py" },
      601: { ppid: 1, cwd: SESSION_CWD, cmdline: "/usr/bin/vim notes.md" },
    });
    expect(swept).toEqual([]);
  });

  it("sweeps what a leftover shell was running, which SIGTERM to the shell leaves behind", () => {
    // What a killed bot leaves: its claude is dead too, and the shell of the
    // command that was running hangs from init. Only the shell's command line
    // mentions Claude (it sources a file in ~/.claude).
    const swept = sweptPids({
      1: init,
      200: { ppid: 1, cwd: SESSION_CWD, cmdline: SHELL_CMD, leader: true },
      201: { ppid: 200, cwd: SESSION_CWD, cmdline: "npm run watch" },
      202: { ppid: 201, cwd: `${SESSION_CWD}/app`, cmdline: "node watch.js" },
      203: { ppid: 200, cwd: "/srv/elsewhere", cmdline: "node server.js" }, // not in the workspace: not ours to judge
    });
    expect(swept).toEqual([200, 201, 202]);
  });

  it("leaves alone a job that a session detached, even below a copy of the CLI's shell", () => {
    // `cd app && nohup job &`: the tool call is over and its shell has ended,
    // but the shell forked a copy of itself for the job. Its command line is the
    // same, and it is not the leader of the process session the CLI started.
    const swept = sweptPids({
      1: init,
      200: { ppid: 1, cwd: SESSION_CWD, cmdline: SHELL_CMD },
      201: { ppid: 200, cwd: `${SESSION_CWD}/app`, cmdline: "npm run long-job" },
      // "claude" in the command line of the job itself says nothing, also not
      // when it was started with setsid:
      210: { ppid: 1, cwd: SESSION_CWD, cmdline: "bash /home/bot/.claude/job.sh --out /tmp/claude" },
      211: { ppid: 1, cwd: SESSION_CWD, cmdline: "python3 /home/bot/claude-bot/job.py", leader: true },
    });
    expect(swept).toEqual([]);
  });

  it("knows the CLI itself, which never leads a process session", () => {
    for (const cli of [
      CLAUDE_CMD,
      "claude --output-format stream-json",
      "/srv/my bots/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --output-format stream-json",
      "node /home/bot/repo/node_modules/@anthropic-ai/claude-agent-sdk/cli.js --output-format stream-json",
    ]) {
      expect(sweptPids({ 1: init, 200: { ppid: 1, cwd: SESSION_CWD, cmdline: cli } }), cli).toEqual([200]);
    }
  });

  it("leaves alone what a live bot's session is running", () => {
    const plan = findOrphans(
      table({
        1: init,
        102: { ppid: 1, cwd: "/home/bot/repo", cmdline: BOT_CMD },
        200: { ppid: 102, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
        201: { ppid: 200, cwd: SESSION_CWD, cmdline: SHELL_CMD },
        202: { ppid: 201, cwd: SESSION_CWD, cmdline: "node watch.js" },
      }),
      { workspaceDir: WORKSPACE, selfPid: SELF },
    );
    expect(plan.sweep).toEqual([]);
    expect(plan.kept.map((k) => [k.pid, k.ownerPid])).toEqual([[200, 102], [201, 102], [202, 102]]);
  });

  it("the daemon is not a bot: its cmdline must not shield orphans from the sweep", () => {
    // src/daemon/index.ts shares the `index.ts` name; only src/index.ts and
    // dist/index.js are bot entry points.
    const swept = sweptPids({
      1: init,
      700: { ppid: 1, cwd: "/home/bot/repo", cmdline: DAEMON_CMD },
      701: { ppid: 700, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
    });
    expect(swept).toEqual([701]);
  });

  it("a claude whose arguments merely mention src/index.ts is not mistaken for a bot", () => {
    // The entry point is recognised by the script the process was started with
    // (its last argument), not by the text appearing anywhere in its argv — a
    // system prompt passed on the command line can say anything.
    const swept = sweptPids({
      1: init,
      1100: {
        ppid: 1,
        cwd: SESSION_CWD,
        cmdline: `${CLAUDE_CMD} --append-system-prompt edit src/index.ts carefully --model x`,
      },
      1101: { ppid: 1100, cwd: SESSION_CWD, cmdline: SHELL_CMD },
    });
    expect(swept).toEqual([1100, 1101]);
  });

  it("recognises both bot entry-point spellings, relative or absolute", () => {
    for (const botCmd of [
      "node src/index.ts",
      "node /home/bot/repo/src/index.ts",
      "node dist/index.js",
      "node /home/bot/repo/dist/index.js",
    ]) {
      const swept = sweptPids({
        1: init,
        800: { ppid: 1, cwd: "/home/bot/repo", cmdline: botCmd },
        801: { ppid: 800, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
      });
      expect(swept, botCmd).toEqual([]);
    }
  });

  it("survives a parent-chain cycle or a missing ancestor without looping or throwing", () => {
    const swept = sweptPids({
      1: init,
      900: { ppid: 901, cwd: SESSION_CWD, cmdline: CLAUDE_CMD },
      901: { ppid: 900, cwd: "/tmp", cmdline: "weird" }, // cycle
      902: { ppid: 99999, cwd: SESSION_CWD, cmdline: CLAUDE_CMD }, // parent vanished mid-scan
    });
    expect(swept).toEqual([900, 902]);
  });

  it("is not fooled by a very deep process chain", () => {
    const rows: Record<number, Row> = { 1: init };
    // bot at the top of a 100-deep chain: further than the walk is willing to go,
    // which must resolve to a decision rather than a hang.
    rows[1000] = { ppid: 1, cwd: "/home/bot/repo", cmdline: BOT_CMD };
    for (let i = 1; i <= 100; i++) {
      rows[1000 + i] = { ppid: 1000 + i - 1, cwd: "/home/bot/repo", cmdline: "sh" };
    }
    rows[2000] = { ppid: 1100, cwd: SESSION_CWD, cmdline: CLAUDE_CMD };
    expect(() => findOrphans(table(rows), { workspaceDir: WORKSPACE, selfPid: SELF })).not.toThrow();
  });
});

describe("sdk orphan sweep: sessions in a channel's project folder", () => {
  const PROJECT = "/srv/website";
  const MARK = workspaceMark(WORKSPACE);
  const MARKED = `${CLAUDE_CMD} --settings {"env":{"DISCORDCLAW_WORKSPACE":"${MARK}"}}`;
  const swept = (rows: Record<number, Row>) => sweptPids({ 1: init, ...rows }, MARK);

  it("sweeps a session of ours and what it runs there", () => {
    expect(
      swept({
        200: { ppid: 1, cwd: PROJECT, cmdline: MARKED },
        201: { ppid: 200, cwd: PROJECT, cmdline: SHELL_CMD, leader: true },
        202: { ppid: 201, cwd: `${PROJECT}/packages/web`, cmdline: "node server.js" },
      }),
    ).toEqual([200, 201, 202]);
  });

  it("leaves alone the claude someone runs there themselves, and one of another install", () => {
    const other = MARKED.replace(MARK, workspaceMark("/home/bot/other/data/sdk/workspace"));
    expect(
      swept({
        200: { ppid: 1, cwd: PROJECT, cmdline: CLAUDE_CMD },
        201: { ppid: 200, cwd: PROJECT, cmdline: SHELL_CMD, leader: true },
        202: { ppid: 201, cwd: PROJECT, cmdline: "node server.js" },
        300: { ppid: 1, cwd: PROJECT, cmdline: other },
        400: { ppid: 1, cwd: PROJECT, cmdline: `vim ${MARK}.txt` },
      }),
    ).toEqual([]);
  });

  it("leaves alone a live bot's session, and what moved to another folder", () => {
    expect(
      swept({
        100: { ppid: 1, cwd: "/home/bot/repo", cmdline: BOT_CMD },
        200: { ppid: 100, cwd: PROJECT, cmdline: MARKED },
        201: { ppid: 200, cwd: PROJECT, cmdline: SHELL_CMD, leader: true },
        300: { ppid: 1, cwd: PROJECT, cmdline: MARKED },
        301: { ppid: 300, cwd: "/srv/website-old", cmdline: "node server.js" },
      }),
    ).toEqual([300]);
  });
});

describe("parseProcStat", () => {
  it("reads the ppid", () => {
    expect(parseProcStat("2038438 (node) S 2038422 1397000 1397000 0 -1 4194304 165049")).toBe(2038422);
  });

  it("copes with a comm that contains spaces and parentheses", () => {
    expect(parseProcStat("77 (my (weird) name) R 4242 77 77 0 -1 0")).toBe(4242);
    expect(parseProcStat("78 (a b c) S 9 78 78 0")).toBe(9);
  });

  it("returns null for garbage rather than a bogus ppid", () => {
    expect(parseProcStat("")).toBeNull();
    expect(parseProcStat("no parens here")).toBeNull();
    expect(parseProcStat("1 (x) S notanumber 1 1")).toBeNull();
  });
});

describe.skipIf(process.platform !== "linux")("linuxProcSource (real /proc)", () => {
  it("reads this process the way the kernel reports it", () => {
    const me = linuxProcSource.read(process.pid);
    expect(me).not.toBeNull();
    expect(me!.ppid).toBe(process.ppid);
    expect(me!.cwd).toBe(readlinkSync(`/proc/${process.pid}/cwd`));
    expect(me!.cmdline).toContain(path.basename(process.execPath));
    expect(me!.leader).toBe(readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ").pop()!.split(" ")[3] === `${process.pid}`);
    expect(me!.cmdline.length).toBe(
      readFileSync(`/proc/${process.pid}/cmdline`, "utf8").replace(/\0/g, " ").length,
    );
  });

  it("lists pids including its own, and returns null for a pid that does not exist", () => {
    expect(linuxProcSource.pids()).toContain(process.pid);
    expect(linuxProcSource.read(2 ** 22 + 12345)).toBeNull();
  });

  it("finds nothing to sweep in a workspace nobody is using", () => {
    const plan = findOrphans(linuxProcSource, {
      workspaceDir: "/nonexistent/workspace/for/test",
      selfPid: process.pid,
    });
    expect(plan.sweep).toEqual([]);
    expect(plan.kept).toEqual([]);
  });
});

describe("macProcSource", () => {
  const PS = [
    "    1     0 Ss   /sbin/launchd",
    `${process.pid}     1 S+   node vitest`,
    `  200     1 Ss   ${SHELL_CMD}`,
    "  201   200 S    sleep 60",
    `  210     1 SN   ${SHELL_CMD}`, // a detached job's
    "  211   210 SN   sleep 60",
    "  300     1 Ss   /bin/zsh -l",
    "  301   300 S+   vim notes.md",
    "",
  ].join("\n");
  const LSOF = `p200\nfcwd\nn${SESSION_CWD}\np201\nfcwd\nn${SESSION_CWD}/app\n`;

  /** `ps` and `lsof`, answered from text. */
  function tools(ps: string, lsof: string) {
    const calls: string[][] = [];
    const run = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      return file.endsWith("/ps") ? ps : lsof;
    };
    return { run, calls };
  }

  it("runs ps once, and lsof once for just the processes the sweep could pick", () => {
    const { run, calls } = tools(PS, LSOF);
    const plan = findOrphans(macProcSource(run), { workspaceDir: WORKSPACE, selfPid: process.pid });
    expect(plan.sweep.map((p) => p.pid)).toEqual([200, 201]);
    expect(calls.map(([file]) => file)).toEqual(["/bin/ps", "/usr/sbin/lsof"]);
    expect(calls[1].at(-1)).toBe("200,201");
  });

  it("does not run lsof when no process looks like a session's", () => {
    const { run, calls } = tools(`${process.pid} 1 S node vitest\n`, "");
    expect(findOrphans(macProcSource(run), { workspaceDir: WORKSPACE, selfPid: process.pid }).sweep).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("refuses to answer from a list that is not complete", () => {
    // Without the whole list, a live bot above a session could be missed.
    expect(() => macProcSource(tools("", "").run)).toThrow(/ps/);
    expect(() => macProcSource(tools("1 0 Ss /sbin/launchd\n", "").run)).toThrow(/ps/);
    expect(() => macProcSource(tools(PS, "").run)).toThrow(/lsof/);
  });
});

describe("sweepOrphanSdkProcesses", () => {
  it("does nothing but say so when the processes cannot be listed (a sandbox)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const swept = sweepOrphanSdkProcesses(() => {
        throw new Error("spawnSync /bin/ps EPERM");
      });
      expect(swept).toBe(0);
      expect(kill).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/boot sweep skipped.*EPERM/));
    } finally {
      warn.mockRestore();
      kill.mockRestore();
    }
  });

  it("only kills what is still the same process after the grace period", async () => {
    ensureSdkDirs();
    const cwd = realpathSync.native(SDK_WORKSPACE_DIR);
    const before = { 200: { ppid: 1, cwd, cmdline: CLAUDE_CMD }, 201: { ppid: 200, cwd, cmdline: "node watch.js" } };
    // 200 ended and its pid went to someone else. 201 lost its parent.
    const after = { 200: { ppid: 1, cwd, cmdline: "vim notes.md" }, 201: { ppid: 1, cwd, cmdline: "node watch.js" } };
    const listings = [before, after];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect(sweepOrphanSdkProcesses(() => table(listings.shift()!), 20)).toBe(2);
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(201, "SIGKILL"));
      expect(kill).not.toHaveBeenCalledWith(200, "SIGKILL");
    } finally {
      log.mockRestore();
      kill.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Real processes
//
// The tests above feed findOrphans() a table. This one asks the kernel: a
// stand-in bot (argv ends in `src/index.ts`, like the real one) owns a
// claude-looking child whose cwd is inside a workspace. While the bot lives the
// child must be left alone; once the bot is SIGKILLed the child is reparented
// away from it and must become sweepable. That reparenting is what makes the
// "no live bot above it" rule equal "orphan", so it is worth seeing happen.
// ---------------------------------------------------------------------------

// `exec -a` (rename argv[0]) is a bash feature; a busybox/dash-only image has
// no bash and this test has nothing to stand in for the SDK's claude with.
const HAS_BASH = spawnSync("bash", ["-c", "exec -a x true"]).status === 0;

/**
 * False in a sandbox on macOS, which does not let `ps` run, and on a system the
 * sweep does not support. On the two it does, no list is a failure, not a skip.
 */
const HAS_PROCESS_LIST = (() => {
  try {
    return systemProcSource() !== null || ["darwin", "linux"].includes(process.platform);
  } catch {
    return false;
  }
})();

describe.skipIf(!HAS_BASH || !HAS_PROCESS_LIST)("findOrphans against real processes", () => {
  const readProcess = (pid: number) => systemProcSource()!.read(pid);

  const cleanup: Array<() => void> = [];
  afterEach(() => {
    while (cleanup.length) {
      try {
        cleanup.pop()!();
      } catch {
        /* best effort */
      }
    }
  });

  function firstLine(child: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = "";
      child.stdout?.on("data", (d: Buffer) => {
        buf += d.toString();
        const nl = buf.indexOf("\n");
        if (nl >= 0) resolve(buf.slice(0, nl));
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`exited before printing: ${buf}`)));
    });
  }

  async function until(cond: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("keeps a live bot's claude, then sweeps it once the bot is gone", async () => {
    const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dc-sweep-")));
    cleanup.push(() => rmSync(workspace, { recursive: true, force: true }));
    const sessionDir = path.join(workspace, "sessions", "1");
    mkdirSync(sessionDir, { recursive: true });

    // The stand-in bot spawns the claude-looking child in the session dir and
    // reports its pid. `exec -a` renames argv[0], so the child's cmdline has
    // "claude" in it exactly as the SDK's binary does.
    // Both stand-ins end themselves after a minute: if the test run is killed
    // mid-test (a CI timeout) afterEach never runs, and nothing should outlive it.
    const botScript = [
      "const { spawn } = require('node:child_process');",
      "const c = spawn('bash', ['-c', 'exec -a claude-fake sleep 60'], { cwd: process.argv[1], stdio: 'ignore' });",
      "console.log(c.pid);",
      "setTimeout(() => process.exit(0), 60000);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const bot = spawn(process.execPath, ["-e", botScript, sessionDir, "src/index.ts"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const botPid = bot.pid!;
    let childPid = 0;
    cleanup.push(() => {
      for (const pid of [childPid, botPid]) {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
      }
    });

    childPid = Number(await firstLine(bot));
    await until(() => {
      const info = readProcess(childPid);
      return !!info && info.cwd === sessionDir && /claude-fake/.test(info.cmdline);
    });
    const opts = { workspaceDir: workspace, selfPid: process.pid };

    // 1. The bot is alive: its child is owned, not an orphan.
    const live = findOrphans(systemProcSource()!, opts);
    expect(live.sweep.map((p) => p.pid)).not.toContain(childPid);
    expect(live.kept.map((k) => [k.pid, k.ownerPid])).toContainEqual([childPid, botPid]);

    // 2. SIGKILL the bot — the case the sweep exists for. The child survives it
    //    and is adopted by init (or a subreaper): no bot above it any more.
    bot.kill("SIGKILL");
    await new Promise<void>((resolve) => bot.once("exit", () => resolve()));
    await until(() => {
      const info = readProcess(childPid);
      return !!info && info.ppid !== botPid;
    });

    const orphaned = findOrphans(systemProcSource()!, opts);
    expect(orphaned.sweep.map((p) => p.pid)).toContain(childPid);
    expect(orphaned.kept.map((k) => k.pid)).not.toContain(childPid);
  });

  /**
   * Runs `command` like the CLI does, in a shell that leads a process session
   * and has ~/.claude in its command line, and then loses the process above it.
   */
  function leftover(name: string, command: string): string {
    // Through SDK_WORKSPACE_DIR as configured: the tests' data folder is in the
    // temp folder, which macOS reports under another path (/private/var/…).
    ensureSdkDirs();
    const sessionDir = path.join(SDK_WORKSPACE_DIR, "sessions", name);
    mkdirSync(sessionDir, { recursive: true });
    cleanup.push(() => rmSync(sessionDir, { recursive: true, force: true }));

    const cli = [
      "const { spawn } = require('node:child_process');",
      "spawn('bash', ['-c', process.argv[1]], { detached: true, stdio: 'ignore' }).unref();",
    ].join(" ");
    const shell = `source /none/.claude/snapshot.sh 2>/dev/null || true\n${command}`;
    expect(spawnSync(process.execPath, ["-e", cli, shell], { cwd: sessionDir }).status).toBe(0);
    return sessionDir;
  }

  /** Empty when it has ended, also when nobody has collected its exit code yet. */
  const commandLine = (pid: number) => readProcess(pid)?.cmdline.replace(/<defunct>/, "") ?? "";
  const read = (dir: string, file: string) =>
    existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), "utf8").trim() : "";

  it("stops a leftover shell and the command it runs", async () => {
    const dir = leftover("sweep-test", "echo $$ > shell.pid; sleep 60 & echo $! > command.pid; wait");
    await until(() => read(dir, "command.pid") !== "");
    const pids = ["shell.pid", "command.pid"].map((file) => Number(read(dir, file)));
    const running = () => pids.filter((pid) => /\.claude|sleep 60/.test(commandLine(pid)));
    cleanup.push(() => running().forEach((pid) => process.kill(pid, "SIGKILL")));
    await until(() => running().length === 2);

    expect(sweepOrphanSdkProcesses()).toBe(2);
    await until(() => running().length === 0);
  });

  it("kills a command that ignores SIGTERM, also when its shell did end", async () => {
    const dir = leftover(
      "sweep-stubborn",
      `bash -c 'trap "" TERM; echo $$ > command.pid; for i in {1..60}; do sleep 1; done'; true`,
    );
    await until(() => read(dir, "command.pid") !== "");
    const pid = Number(read(dir, "command.pid"));
    cleanup.push(() => commandLine(pid).includes("trap") && process.kill(pid, "SIGKILL"));

    expect(sweepOrphanSdkProcesses(undefined, 500)).toBeGreaterThanOrEqual(2);
    await until(() => !commandLine(pid).includes("trap"));
  });

  it("lets a job that was detached on purpose finish", async () => {
    // Two ways to write it. In the second one the job has its own process group.
    const dir = leftover(
      "sweep-detached",
      [
        "mkdir app",
        "cd app && (sleep 1; echo finished > ../first) > log 2>&1 &",
        "set -m",
        "(sleep 1; echo finished > second) > /dev/null 2>&1 &",
        "echo $$ > shell.pid",
      ].join("\n"),
    );
    await until(() => read(dir, "shell.pid") !== "" && commandLine(Number(read(dir, "shell.pid"))) === "");

    expect(sweepOrphanSdkProcesses()).toBe(0);
    await until(() => read(dir, "first") === "finished" && read(dir, "second") === "finished");
  });
});
