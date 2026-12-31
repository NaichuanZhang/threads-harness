// ---------------------------------------------------------------------------
// Fetching one commit of a GitHub repository, to look at before it is used
//
// What somebody approves has to be what is used later. So a fetch says which commit it
// got and has a fingerprint of the files, and nothing in it leads out of its folder.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isInsideDir } from "../sdk/session-dirs.js";

const run = promisify(execFile);

const TIMEOUT_MS = 60_000;
export const MOST_FILES = 500;
export const MOST_BYTES = 20 * 1024 * 1024;

export interface GitHubAddress {
  owner: string;
  repo: string;
  /** A branch, tag or commit. Empty: the default branch. */
  ref?: string;
  /** A folder in it. Empty: the root. */
  path?: string;
}

export interface FetchedCommit {
  /** A temporary folder with the files of this commit. The caller removes it. */
  root: string;
  commit: string;
  /** When it was committed, as its author says. */
  committedAt: Date;
}

export interface FileFound {
  /** Relative to the folder, with `/`. */
  path: string;
  bytes: number;
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/** The folder an address leads to. Of `…/blob/…/SKILL.md` it is the one with that file. */
export function parseGitHubAddress(url: string): GitHubAddress {
  const wrong = (why: string) => new Error(`${why}. An address looks like https://github.com/owner/name or https://github.com/owner/name/tree/main/folder`);
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw wrong("This is not an address");
  }
  const parts = parsed.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const isRaw = parsed.hostname === "raw.githubusercontent.com";
  if (parsed.protocol !== "https:" || (!isRaw && !["github.com", "www.github.com"].includes(parsed.hostname))) throw wrong("Only addresses of github.com work");

  const [owner = "", repoWithSuffix = "", ...rest] = parts;
  const repo = repoWithSuffix.replace(/\.git$/, "");
  if (!NAME.test(owner) || !NAME.test(repo)) throw wrong("The owner or the repository is missing");

  const kind = isRaw ? "blob" : rest.shift();
  if (kind === undefined) return { owner, repo };
  if (!["tree", "blob", "commit"].includes(kind) || rest.length === 0) throw wrong("This does not lead to a repository or a folder in it");
  if (isRaw && rest[0] === "refs") rest.splice(0, 2); // refs/heads/main
  const [ref = "", ...inside] = rest;
  if (!REF.test(ref) || inside.includes("..")) throw wrong("This does not lead to a repository or a folder in it");
  if (kind === "blob" && inside.pop() !== "SKILL.md") throw wrong("A file has to be a SKILL.md");
  return { owner, repo, ref, ...(inside.length > 0 ? { path: inside.join("/") } : {}) };
}

/** Throws with what git said. `from`: where repositories are, for tests. */
export async function fetchCommit({ owner, repo, ref }: GitHubAddress, from = "https://github.com"): Promise<FetchedCommit> {
  const root = mkdtempSync(path.join(tmpdir(), "th-fetch-"));
  const git = async (...args: string[]) =>
    (await run("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], { timeout: TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();
  try {
    await git("init", "-q");
    await git("fetch", "-q", "--depth", "1", "--no-tags", `${from}/${owner}/${repo}.git`, ref ?? "HEAD");
    await git("checkout", "-q", "FETCH_HEAD");
    const [commit = "", at = ""] = (await git("log", "-1", "--format=%H %cI")).split(" ");
    rmSync(path.join(root, ".git"), { recursive: true, force: true });
    return { root, commit, committedAt: new Date(at) };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    const said = (err as { stderr?: string }).stderr?.trim().split("\n").at(-1) || (err instanceof Error ? err.message : String(err));
    throw new Error(`Could not get ${owner}/${repo}${ref ? ` at ${ref}` : ""} from GitHub: ${said}`);
  }
}

/** All files of a folder, sorted. Throws when it is too large or a link leads out of it. */
export function filesOf(dir: string): FileFound[] {
  const base = realpathSync.native(dir);
  const files: FileFound[] = [];
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const full = path.join(folder, name);
      const relative = path.relative(base, full).split(path.sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() && !leadsInside(base, full)) throw new Error(`${relative} is a link out of the folder`);
      if (stat.isDirectory()) walk(full);
      else files.push({ path: relative, bytes: stat.size });
      if (files.length > MOST_FILES) throw new Error(`More than ${MOST_FILES} files`);
    }
  };
  walk(base);
  if (bytesOf(files) > MOST_BYTES) throw new Error(`Larger than ${MOST_BYTES / 1024 / 1024} MB`);
  return files;
}

export const bytesOf = (files: readonly FileFound[]): number => files.reduce((sum, { bytes }) => sum + bytes, 0);

/** An absolute link breaks as soon as the folder moves, and one to nothing could lead anywhere later. */
function leadsInside(base: string, link: string): boolean {
  if (path.isAbsolute(readlinkSync(link))) return false;
  try {
    return isInsideDir(base, realpathSync.native(link));
  } catch {
    return false;
  }
}

/** Changes when a name, a content, a link or an executable bit does. */
export function fingerprintOf(dir: string): string {
  const hash = createHash("sha256");
  for (const { path: file } of filesOf(dir)) {
    const full = path.join(dir, file);
    const stat = lstatSync(full);
    const content = stat.isSymbolicLink() ? readlinkSync(full) : readFileSync(full);
    hash.update(`${file}\0${stat.isSymbolicLink() ? "link" : stat.mode & 0o100 ? "program" : "file"}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex");
}
