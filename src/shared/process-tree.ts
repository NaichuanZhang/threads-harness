// A program and everything it started, by who started whom. A process group is not enough:
// `timeout` makes one of its own, and one of our own would outlive a bot that is killed.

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

function childrenInProc(): ChildrenOf {
  const pairs = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const parent = parseProcStat(readFileSync(`/proc/${name}/stat`, "utf8"));
      return parent === null ? [] : [[Number(name), parent] as const];
    } catch {
      return []; // it has ended
    }
  });
  return async (parents) => pairs.filter(([, parent]) => parents.includes(parent)).map(([child]) => child);
}

/** `ps` is not allowed in the sandbox of start:mac, and pgrep is. */
const childrenByPgrep: ChildrenOf = async (parents) => {
  try {
    return (await run("pgrep", ["-P", parents.join(",")])).stdout.split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // it says so with an exit code when there are none
  }
};

/** Those that were still there. */
export const signalAll = (pids: readonly number[], name: NodeJS.Signals | 0): number[] =>
  pids.filter((pid) => {
    try {
      return process.kill(pid, name);
    } catch {
      return false;
    }
  });
