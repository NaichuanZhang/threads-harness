// Runs git for the bot itself, for a channel's project and its worktrees. What a
// session does with git is its own affair.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Long enough to check out a large repository. */
const GIT_TIMEOUT_MS = 5 * 60_000;

/** What went wrong in git's own words, without the progress and hook output around it. */
function reason(err: unknown): string {
  const { code, killed, stderr } = err as { code?: unknown; killed?: boolean; stderr?: string };
  if (code === "ENOENT") return "git is not installed";
  if (killed) return "git took too long";
  const lines = (stderr ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const own = lines.filter((line) => /^(fatal|error): /.test(line));
  return (own.length > 0 ? own : lines.slice(-1)).join(" ").replace(/^(fatal|error): /, "") || `git ended with code ${code}`;
}

/** Run git in a folder and return what it printed. Throws with git's own reason. */
export async function git(folder: string, ...args: string[]): Promise<string> {
  // English, so the reason can be found. The others are set while a git hook runs,
  // and would point git at that hook's repository.
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  try {
    const { stdout } = await run("git", ["-C", folder, ...args], { env, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return stdout.replace(/\n$/, "");
  } catch (err) {
    throw new Error(reason(err));
  }
}
