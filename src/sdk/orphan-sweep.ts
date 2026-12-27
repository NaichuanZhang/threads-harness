// ---------------------------------------------------------------------------
// Boot-time orphan sweep: deciding who is an orphan
//
// If the bot is SIGKILLed, its SDK child processes can outlive it, so every
// boot looks for them and SIGTERMs them. The old rule was "a claude process
// whose cwd is under the SDK workspace". That is right for the leftovers of a
// dead bot and wrong for a bot that is alive: a second instance booting next to
// a running one killed the running bot's live sessions, which the running bot
// reported as `SDK session error: Claude Code process exited with code 143`.
//
// (It happened when the watchdog daemon orphaned a healthy bot and then
// respawned doomed replacements — each replacement swept the live bot's
// children before dying on EADDRINUSE.)
//
// An orphan is a process with no live bot above it, so the rule is: a workspace
// claude is swept only if no ancestor is a bot instance. That includes the
// Bash-tool shells and anything else beneath a session, which is why the whole
// parent chain is walked rather than just the immediate parent.
//
// A session's process is recognised by its working folder and its command line.
// When the bot's claude is killed with it, only the shell of the running command
// is left (its command line sources a file in ~/.claude), and SIGTERM ends a
// shell but not what it started. So the processes below a session's process are
// swept too, if they are in the workspace as well.
//
// A job that was detached on purpose must live on. `cd app && nohup job &` keeps
// a copy of the CLI's shell above the job, with the same command line. The CLI
// starts every shell as the leader of a process session of its own (setsid), and
// a copy never is one, so only the leader counts. A command whose shell is gone
// cannot be told from such a job, and is left alone too.
//
// In a channel's project folder the working folder says nothing: the person
// hosting the bot may run claude there too. A session is known there by the mark
// the bot puts on its command line (session-dirs.ts#workspaceMark), and what is
// below it counts when it works in that session's folder. A shell has no mark, so
// there it is swept only while its claude is still above it.
//
// This module is pure over a `ProcSource` so the decision can be tested without
// touching the system, and it imports session-dirs.ts only (never session.ts —
// that pulls the database module graph into whatever imports it).
// ---------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { isInsideDir } from "./session-dirs.js";

/** What the sweep needs to know about one process. */
export interface ProcInfo {
  ppid: number;
  /** null when unreadable (another user's process, a kernel thread). */
  cwd: string | null;
  /** argv joined with spaces. */
  cmdline: string;
  /** Whether it leads a process session (setsid), as each shell the CLI starts does. */
  leader: boolean;
}

export interface ProcSource {
  pids(): number[];
  /** null when the process is gone or unreadable. */
  read(pid: number): ProcInfo | null;
}

export interface SweepTarget {
  pid: number;
  cmdline: string;
}

export interface KeptProcess {
  pid: number;
  cmdline: string;
  /** The live bot instance (or this process) that owns it. */
  ownerPid: number;
}

export interface SweepPlan {
  /** Orphans: SIGTERM these. */
  sweep: SweepTarget[];
  /** Workspace processes that belong to a live bot and must be left alone. */
  kept: KeptProcess[];
}

/** The SDK's claude binary, or its cli.js: the program itself, so before the first option. */
const CLI = /^(?:(?! -).)*(?:^|\/)(?:claude[^\s/]*|cli\.js)(?:\s|$)/;

/** The shell it runs a command in: `/bin/zsh -c source ~/.claude/shell-snapshots/…`. */
const CLI_SHELL = /^\S*sh (?:-\w+ )*-c .*claude/s;

/** The CLI, or the shell of a command it is running. */
function isSdkProcess({ cmdline, leader }: Pick<ProcInfo, "cmdline" | "leader">): boolean {
  return CLI.test(cmdline) || (leader && CLI_SHELL.test(cmdline));
}

/**
 * A bot instance, recognised by the script it was started with — the *last*
 * argument, so a claude whose system prompt merely mentions `src/index.ts`
 * cannot pass for one. `src/daemon/index.ts` does not match: the daemon is not
 * a bot and shields nothing.
 */
const BOT_ENTRYPOINT = /(?:^|[\s/])(?:src\/index\.ts|dist\/index\.js)\s*$/;

/** Far deeper than any real session chain; bounds the walk against a cycle. */
const MAX_ANCESTOR_HOPS = 128;

export function findOrphans(
  source: ProcSource,
  opts: { workspaceDir: string; selfPid: number; mark?: string },
): SweepPlan {
  const cache = new Map<number, ProcInfo | null>();
  const read = (pid: number): ProcInfo | null => {
    if (!cache.has(pid)) cache.set(pid, source.read(pid));
    return cache.get(pid) ?? null;
  };

  const inWorkspace = (info: ProcInfo): boolean =>
    info.cwd !== null && isInsideDir(opts.workspaceDir, info.cwd);
  const isMarked = ({ cmdline }: ProcInfo): boolean =>
    opts.mark !== undefined && CLI.test(cmdline) && cmdline.includes(opts.mark);
  const isSession = (info: ProcInfo): boolean => isMarked(info) || (isSdkProcess(info) && inWorkspace(info));
  /** Whether something started by `session` still works where that session does. */
  const inSameFolder = (session: ProcInfo, info: ProcInfo): boolean =>
    inWorkspace(info) || (session.cwd !== null && info.cwd !== null && isInsideDir(session.cwd, info.cwd));

  /**
   * What is above `info`: the live bot (or ourselves) that owns it, or null,
   * and whether it was started by a session's process, in that session's folder.
   */
  const above = (info: ProcInfo): { ownerPid: number | null; inSession: boolean } => {
    const seen = new Set<number>();
    let inSession = false;
    let ppid = info.ppid;
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS && ppid > 0 && !seen.has(ppid); hop++) {
      seen.add(ppid);
      // Ourselves — checked before the init test: in a container we may *be*
      // PID 1, and our own children are then reparented-looking `ppid 1`.
      if (ppid === opts.selfPid) return { ownerPid: ppid, inSession };
      // init, or a container's PID 1 that is not us: nothing above it, so
      // whatever hangs from it is an orphan.
      if (ppid === 1) break;
      const parent = read(ppid);
      if (!parent) break;
      if (BOT_ENTRYPOINT.test(parent.cmdline)) return { ownerPid: ppid, inSession };
      inSession ||= isSession(parent) && inSameFolder(parent, info);
      ppid = parent.ppid;
    }
    return { ownerPid: null, inSession };
  };

  const plan: SweepPlan = { sweep: [], kept: [] };

  for (const pid of source.pids()) {
    if (pid === opts.selfPid) continue;
    const info = read(pid);
    if (!info) continue;
    const { ownerPid, inSession } = above(info);
    if (!inSession && !isSession(info)) continue;

    if (ownerPid !== null) {
      plan.kept.push({ pid, cmdline: info.cmdline, ownerPid });
    } else {
      plan.sweep.push({ pid, cmdline: info.cmdline });
    }
  }

  return plan;
}

/**
 * The fields of a /proc/<pid>/stat line after the command name: state, ppid,
 * pgrp, session, … The name is in parentheses and may itself contain spaces and
 * parentheses, so they are counted from the *last* `)`.
 */
function statFields(raw: string): string[] {
  const close = raw.lastIndexOf(")");
  return close < 0 ? [] : raw.slice(close + 1).trim().split(/\s+/);
}

/** ppid out of a /proc/<pid>/stat line. */
export function parseProcStat(raw: string): number | null {
  const ppid = Number(statFields(raw)[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/** The real /proc. */
export const linuxProcSource: ProcSource = {
  pids() {
    try {
      return readdirSync("/proc")
        .filter((entry) => /^\d+$/.test(entry))
        .map(Number);
    } catch {
      return [];
    }
  },

  read(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = parseProcStat(stat);
      if (ppid === null) return null;

      let cwd: string | null = null;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        // not ours, or a kernel thread
      }

      let cmdline = "";
      try {
        cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      } catch {
        // exited between the two reads
      }

      return { ppid, cwd, cmdline, leader: Number(statFields(stat)[3]) === pid };
    } catch {
      return null; // gone
    }
  },
};

/** Runs a program and returns what it printed. Throws when it could not run. */
type RunTool = (file: string, args: string[]) => string;

const runTool: RunTool = (file, args) => {
  const { error, stdout } = spawnSync(file, args, {
    encoding: "utf8",
    env: { LC_ALL: "en_US.UTF-8" }, // else lsof escapes anything but ASCII
    maxBuffer: 64 * 1024 * 1024,
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (error) throw error;
  return stdout;
};

/**
 * macOS has no /proc: `ps` lists the processes, and `lsof` the working folders
 * of the few the sweep could pick. Both run once, right here.
 *
 * Throws when either is missing or refused (a sandbox stops `ps`, which is
 * setuid). Half a list is no use: a live bot missing from it would look dead.
 */
export function macProcSource(run: RunTool = runTool): ProcSource {
  const processes = new Map<number, Omit<ProcInfo, "cwd">>();
  for (const line of run("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,args="]).split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!row) continue;
    const [, pid, ppid, state, cmdline] = row;
    processes.set(Number(pid), { ppid: Number(ppid), cmdline, leader: state.includes("s") });
  }
  if (!processes.has(process.pid)) throw new Error("ps did not list the running processes");

  const mayBeSwept = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let info = processes.get(pid); info && !seen.has(pid); info = processes.get(pid)) {
      if (isSdkProcess(info)) return true;
      seen.add(pid);
      pid = info.ppid;
    }
    return false;
  };
  const candidates = [...processes.keys()].filter(mayBeSwept);

  // One "p<pid>" line per process, then "n<folder>".
  const folders = new Map<number, string>();
  if (candidates.length > 0) {
    let pid = 0;
    const listing = run("/usr/sbin/lsof", ["-bw", "-a", "-d", "cwd", "-Fpn", "-p", candidates.join(",")]);
    for (const line of listing.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) folders.set(pid, line.slice(1));
    }
    if (folders.size === 0) throw new Error("lsof did not list any working folder");
  }

  return {
    pids: () => [...processes.keys()],
    read: (pid) => {
      const info = processes.get(pid);
      return info ? { ...info, cwd: folders.get(pid) ?? null } : null;
    },
  };
}

/** The processes of this machine, or null on a system we cannot ask. May throw, see above. */
export function systemProcSource(): ProcSource | null {
  if (process.platform === "darwin") return macProcSource();
  return process.platform === "linux" && existsSync("/proc") ? linuxProcSource : null;
}
