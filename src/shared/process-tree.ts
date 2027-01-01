// A program and everything it started, by who started whom. For most a process group is not enough:
// `timeout` makes one of its own, and one of ours would outlive a bot that is killed. What the bot
// keeps running has a group all the same (plugins/services.ts), and is looked for by both.

import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { parseProcStat } from "../sdk/orphan-sweep.js";

const run = promisify(execFile);

/** The process itself first. Only that one where the system does not say more. */
export async function treeOf(pid: number): Promise<number[]> {
  const childrenOf = process.platform === "linux" ? childrenInProc() : childrenByPgrep;
  let all = [pid], newest = [pid];
  while (newest.length > 0) {
    const known = all;
    newest = (await childrenOf(newest)).filter((child) => !known.includes(child));
    all = [...known, ...newest];
  }
  return all;
}

type ChildrenOf = (parents: number[]) => Promise<number[]>;

/** What `read` finds in the `stat` of every process. Nothing where there is no /proc. */
function inProc<T>(read: (stat: string) => T | null): (readonly [pid: number, found: T])[] {
  let names: string[];
  try {
    names = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const found = read(readFileSync(`/proc/${name}/stat`, "utf8"));
      return found === null ? [] : [[Number(name), found] as const];
    } catch {
      return []; // it has ended
    }
  });
}

function childrenInProc(): ChildrenOf {
  const pairs = inProc(parseProcStat);
  return async (parents) => pairs.filter(([, parent]) => parents.includes(parent)).map(([child]) => child);
}

/** `ps` is not allowed in the sandbox of start:mac, and pgrep is. */
async function pgrep(...args: string[]): Promise<number[]> {
  try {
    return (await run("pgrep", args)).stdout.split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // it says so with an exit code when there are none
  }
}
const childrenByPgrep: ChildrenOf = (parents) => pgrep("-P", parents.join(","));

/** Who is in this process group. Zombies are left out: they have ended, and only their parent can clear them away. */
export async function groupOf(id: number): Promise<number[]> {
  if (process.platform !== "linux") return pgrep("-g", String(id));
  // After the name, which is in brackets and can have spaces: state, parent, group.
  return inProc((stat) => {
    const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return state !== "Z" && Number(group) === id ? id : null;
  }).map(([pid]) => pid);
}

/** Those that were still there. */
export const signalAll = (pids: readonly number[], name: NodeJS.Signals | 0): number[] =>
  pids.filter((pid) => {
    try {
      return process.kill(pid, name);
    } catch {
      return false;
    }
  });
