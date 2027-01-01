// ---------------------------------------------------------------------------
// One folder of one commit on GitHub, to look at before it is used
//
// What somebody approves has to be what is used later, so a fetch says which commit it got.
// Nothing of the repository is checked out: its own settings could make git ask other servers
// or write one file over another. Its list of files is read, and then only the files of the
// one folder, each under the name it has in that list.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../logging/logger.js";
import { MOST_BYTES, MOST_FILES } from "./folder.js";
import type { GitHubAddress } from "./github-address.js";

const run = promisify(execFile);
const log = createLogger("skills");

const TIMEOUT_MS = 60_000;
/** What git may store for one fetch. More than the files, because the list of a large repository is large too. */
const MOST_FETCHED = 60 * 1024 * 1024;
const MOST_OUTPUT = 64 * 1024 * 1024;
const MOST_LINKS = 10;

const LINK = "120000", PROGRAM = "100755", OTHER_REPOSITORY = "160000";
const FULL_COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const LFS = "version https://git-lfs.github.com/spec/";

export interface FetchedFolder {
  /** A temporary folder with its files and nothing else. The caller removes it. */
  dir: string;
  /** Where it is in the repository. Empty: the root. */
  folder: string;
  /** `refs/heads/…`, `refs/tags/…`, a commit or `HEAD`. The same again finds what is newer. */
  ref: string;
  commit: string;
  committedAt: Date;
  /**
   * Only its number was given, and it is not the newest one of a branch or a tag. GitHub has
   * the commits of everybody's copy under the address of the original, so it can be from anybody.
   */
  isOnlyNumber: boolean;
}

interface Entry {
  mode: string;
  id: string;
  path: string;
}

/** What is in a commit. */
export class Tree {
  private readonly entries: ReadonlyMap<string, Entry>;
  private readonly folders: ReadonlySet<string>;

  constructor(entries: readonly Entry[]) {
    this.entries = new Map(entries.map((entry) => [entry.path, entry]));
    this.folders = new Set(["", ...entries.flatMap(({ path: file }) => foldersAbove(file))]);
  }

  file(name: string): Entry | undefined {
    return this.entries.get(name);
  }

  hasFolder(name: string): boolean {
    return this.folders.has(name);
  }

  foldersIn(folder: string): string[] {
    return [...this.folders].filter((name) => name !== "" && parentOf(name) === folder).sort();
  }

  filesIn(folder: string): Entry[] {
    const start = folder ? `${folder}/` : "";
    return [...this.entries.values()].flatMap((entry) => (entry.path.startsWith(start) ? [{ ...entry, path: entry.path.slice(start.length) }] : []));
  }
}

const MOST_NAMED = 20;

/**
 * The folder with this file: the one the address leads to, or else the only one of the folders
 * in it and in its folder `inside`. With several, the address has to say which. Folders with a
 * dot in front are for other programs. `none`: what to say when there is no such file.
 */
export function folderWith(tree: Tree, start: string, file: string, inside: string, { none = `There is no ${file} in it` } = {}): string {
  const has = (folder: string) => tree.file(folder ? `${folder}/${file}` : file) !== undefined;
  if (has(start)) return start;
  const [first, ...others] = [...tree.foldersIn(start), ...tree.foldersIn(start ? `${start}/${inside}` : inside)].filter((folder) => has(folder) && !path.posix.basename(folder).startsWith("."));
  if (first === undefined) throw new Error(none);
  if (others.length > 0) {
    const named = [first, ...others].slice(0, MOST_NAMED);
    const more = others.length + 1 - named.length;
    throw new Error(`There are several ${inside} in it: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Give the address of the folder of one`);
  }
  return first;
}

const parentOf = (name: string): string => (name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "");
const foldersAbove = (name: string): string[] => name.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));

/**
 * `choose`: which folder is wanted, from the one that the address leads to. `without`: what is
 * left out of it. `from`: where repositories are, for tests. Throws with a reason for people.
 */
export async function fetchFolder(address: GitHubAddress, choose: (tree: Tree, start: string) => string, without: (file: string) => boolean = () => false, from = "https://github.com"): Promise<FetchedFolder> {
  const { owner, repo } = address;
  const root = mkdtempSync(path.join(tmpdir(), "th-fetch-git-"));
  const dir = mkdtempSync(path.join(tmpdir(), "th-fetch-"));
  try {
    const git = new Git(root, `${owner}/${repo}`);
    await git.open(`${from}/${owner}/${repo}.git`);
    const { ref, wanted, isOnlyNumber } = await locate(git, address);
    const { commit, committedAt } = await git.fetchCommit(ref);
    const tree = await git.list(commit);
    const start = await follow(git, tree, wanted);
    if (!tree.hasFolder(start)) throw new Error(tree.file(start) ? `${start} is a file, not a folder` : `There is no folder ${wanted} in ${owner}/${repo}`);
    const folder = choose(tree, start);
    await writeFiles(git, tree.filesIn(folder).filter((entry) => !without(entry.path)), dir);
    return { dir, folder, ref, commit, committedAt, isOnlyNumber };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    // It can have thousands of files, and git may still be writing when it was stopped.
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

class Git {
  constructor(private readonly root: string, private readonly name: string) {}

  private async run(args: string[], { input, most = MOST_OUTPUT, signal }: { input?: string; most?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" };
    const running = run("git", ["-c", "core.hooksPath=/dev/null", "--git-dir", this.root, ...args], { timeout: TIMEOUT_MS, maxBuffer: most, encoding: "buffer", env, signal });
    running.child.stdin?.on("error", () => {}); // it has ended already, and says why itself
    running.child.stdin?.end(input ?? "");
    return (await running).stdout;
  }

  /** Something that asks GitHub, stopped once it brings too much. */
  private async ask(args: string[]): Promise<Buffer> {
    const stop = new AbortController();
    const watch = setInterval(() => sizeOf(path.join(this.root, "objects")) > MOST_FETCHED && stop.abort(), 250);
    try {
      return await this.run(args, { signal: stop.signal });
    } catch (err) {
      log.warn(`git could not get ${this.name}`, { said: (err as { stderr?: Buffer }).stderr?.toString().slice(0, 2000) });
      throw new Error(`Could not get ${this.name} from GitHub: ${stop.signal.aborted ? "it is too large" : reasonOf(err)}`);
    } finally {
      clearInterval(watch);
    }
  }

  async open(url: string): Promise<void> {
    await this.run(["init", "-q", "--bare", "--object-format=sha1"]);
    await this.run(["remote", "add", "origin", url]);
  }

  /** The commits that branches and tags are at, by name. */
  async names(): Promise<Map<string, string>> {
    const lines = (await this.ask(["ls-remote", "origin", "refs/heads/*", "refs/tags/*"])).toString().split("\n").filter(Boolean);
    return new Map(lines.map((line) => line.split("\t") as [string, string]).map(([id, ref]) => [ref, id]));
  }

  async fetchCommit(ref: string): Promise<{ commit: string; committedAt: Date }> {
    await this.ask(["fetch", "-q", "--depth", "1", "--no-tags", "--filter=blob:none", "origin", ref]);
    const commit = (await this.run(["rev-parse", "FETCH_HEAD^{commit}"])).toString().trim();
    const committedAt = new Date((await this.run(["show", "-s", "--no-show-signature", "--format=%cI", commit])).toString().trim());
    if (!FULL_COMMIT.test(commit) || Number.isNaN(committedAt.getTime())) throw new Error(`git says nothing usable about ${this.name}`);
    return { commit, committedAt };
  }

  async list(commit: string): Promise<Tree> {
    const lines = (await this.run(["ls-tree", "-r", "-z", "--full-tree", commit])).toString().split("\0").filter(Boolean);
    return new Tree(lines.flatMap((line) => {
      const [, mode, id, file] = /^(\d+) \w+ ([0-9a-f]+)\t([^]*)$/.exec(line) ?? [];
      return mode && id && file ? [{ mode, id, path: file }] : [];
    }));
  }

  /** The contents of files, by id. */
  async read(entries: readonly Entry[]): Promise<Map<string, Buffer>> {
    const ids = [...new Set(entries.map(({ id }) => id))];
    if (ids.length === 0) return new Map();
    // Without "noop" git tells GitHub what it has, and GitHub leaves out files that belong to it.
    await this.ask(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "origin", ...ids]);
    const input = `${ids.join("\n")}\n`;
    const sizes = (await this.run(["cat-file", "--batch-check"], { input })).toString().trim().split("\n").map((line) => Number(line.split(" ")[2]));
    if (sizes.length !== ids.length || sizes.some(Number.isNaN)) throw new Error(`Some files of ${this.name} did not arrive`);
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    if (bytes > MOST_BYTES) throw new Error(`Larger than ${MOST_BYTES / 1024 / 1024} MB`);
    // For each: `<id> blob <size>`, a line break, the content, a line break.
    const all = await this.run(["cat-file", "--batch"], { input, most: bytes + 200 * ids.length });
    const found = new Map<string, Buffer>();
    let at = 0;
    for (const [index, id] of ids.entries()) {
      const start = all.indexOf(10, at) + 1;
      const end = start + sizes[index]!;
      found.set(id, all.subarray(start, end));
      at = end + 1;
    }
    return found;
  }
}

function reasonOf(err: unknown): string {
  const { stderr, killed, message } = err as { stderr?: Buffer; killed?: boolean; message: string };
  if (killed) return `that took longer than ${TIMEOUT_MS / 1000} seconds`;
  const said = stderr?.toString() ?? "";
  if (/could not read (Username|Password)|Authentication failed|Repository not found|repository '.*' not found/i.test(said)) return "there is no such repository, or this machine may not read it";
  // The first one has the cause, and the others what failed because of it.
  return said.split("\n").find((line) => /^(fatal|error): /.test(line)) ?? message.split("\n")[0]!;
}

function sizeOf(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? sizeOf(path.join(dir, entry.name)) : statSync(path.join(dir, entry.name)).size), 0);
  } catch {
    return 0; // git moves its files around
  }
}

// ---------------------------------------------------------------------------
// Which commit, and which folder
// ---------------------------------------------------------------------------

/** The longest branch or tag that the address starts with, or else a commit. */
async function locate(git: Git, { rest, ref: known }: GitHubAddress): Promise<{ ref: string; wanted: string; isOnlyNumber: boolean }> {
  if (known || rest.length === 0) return { ref: known ?? "HEAD", wanted: rest.join("/"), isOnlyNumber: false };
  const names = await git.names();
  for (let length = rest.length; length > 0; length--) {
    const name = rest.slice(0, length).join("/");
    const ref = [`refs/heads/${name}`, `refs/tags/${name}`].find((one) => names.has(one));
    if (ref) return { ref, wanted: rest.slice(length).join("/"), isOnlyNumber: false };
  }
  const [first = "", ...folder] = rest;
  if (first === "HEAD") return { ref: "HEAD", wanted: folder.join("/"), isOnlyNumber: false };
  if (FULL_COMMIT.test(first)) return { ref: first, wanted: folder.join("/"), isOnlyNumber: ![...names.values()].includes(first) };
  if (/^[0-9a-f]{4,39}$/.test(first)) throw new Error(`There is no branch or tag ${first} in it. Of a commit give the whole id, all 40 signs`);
  throw new Error(`There is no branch or tag ${first} in it`);
}

/** Where a folder really is: repositories have links to folders of theirs. */
async function follow(git: Git, tree: Tree, wanted: string, links = 0): Promise<string> {
  const link = [...foldersAbove(wanted), wanted].find((name) => tree.file(name)?.mode === LINK);
  if (link === undefined) return wanted;
  if (links === MOST_LINKS) throw new Error(`${link} is a link that leads in circles`);
  const entry = tree.file(link)!;
  const leadsTo = (await git.read([entry])).get(entry.id)!.toString();
  const target = path.posix.join(parentOf(link), leadsTo, wanted.slice(link.length)).replace(/\/$/, "");
  if (path.posix.isAbsolute(leadsTo) || target.split("/")[0] === "..") throw new Error(`${link} is a link out of the repository`);
  return follow(git, tree, target === "." ? "" : target, links + 1);
}

// ---------------------------------------------------------------------------
// Writing it down
// ---------------------------------------------------------------------------

async function writeFiles(git: Git, files: readonly Entry[], dir: string): Promise<void> {
  if (files.length > MOST_FILES) throw new Error(`More than ${MOST_FILES} files`);
  const other = files.find(({ mode }) => mode === OTHER_REPOSITORY);
  if (other) throw new Error(`${other.path} is another repository in it (a submodule), which would be missing`);
  const strange = files.find((file) => file.path.split("/").some((part) => part === "" || part === "." || part === ".." || /[\\\p{Cc}]/u.test(part)));
  if (strange) throw new Error(`A file in it has the name ${JSON.stringify(strange.path)}`);
  const contents = await git.read(files);
  // Folders first and links last, so that nothing is written through a link.
  for (const { path: name } of files) mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  for (const { path: name, mode, id } of [...files].sort((a, b) => Number(a.mode === LINK) - Number(b.mode === LINK))) {
    const content = contents.get(id)!;
    if (content.subarray(0, LFS.length).toString() === LFS) throw new Error(`${name} is kept in Git LFS, which does not work here`);
    writeOne(path.join(dir, name), name, content, mode);
  }
}

/** A disk that ignores case takes two names for one, and then one file would hide the other. */
function writeOne(full: string, name: string, content: Buffer, mode: string): void {
  try {
    if (mode === LINK) return symlinkSync(content.toString(), full);
    writeFileSync(full, content, { flag: "wx" });
    chmodSync(full, mode === PROGRAM ? 0o755 : 0o644);
  } catch (err) {
    if (["EEXIST", "ENOTDIR", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw new Error(`${name} has the same name as another file in it, but for capitals`);
    throw err;
  }
}
