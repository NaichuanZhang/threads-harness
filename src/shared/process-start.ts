// When a process was started, in whatever words the system has for it. With its id this names one
// process for good: an id alone is given to another one later.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Null when there is none, or the system does not say. */
export function startOf(pid: number): string | null {
  try {
    // The name of the program is in brackets and can have spaces. The start is the 20th field after it.
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19] ?? null;
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim() || null;
  } catch {
    return null;
  }
}
