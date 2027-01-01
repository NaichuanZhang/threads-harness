// ---------------------------------------------------------------------------
// The folder a session works in
//
// Its own folder (session-dirs.ts), unless the channel has a project. The choice
// is made once, when a conversation starts, and kept on the thread's settings
// row: another project for the channel does not move the threads that are there,
// whose conversations are full of paths. `/clear` makes the thread choose again.
//
// Only the agent's working folder moves. Notes and uploads stay in the session's
// own folder, because in a shared one threads would overwrite each other's.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { hasUnlimitedConversation } from "./conversations.js";
import { git } from "./git.js";
import { findRepository, readProject, type Project } from "./project.js";
import { profileAt } from "../shared/config.js";
import { safeSegment, sdkSessionDir } from "./session-dirs.js";

const WORK_DIR_SETTING = "workDir";

const workDirSchema = z.object({
  /** The agent's cwd. */
  dir: z.string(),
  /** Set when the folder is this thread's own copy of a repository. */
  worktree: z
    .object({
      repo: z.string(),
      /** The top of the worktree. `dir` is below it when the project is part of a repository. */
      root: z.string(),
      branch: z.string(),
      /** The commit to start from. Absent: the one checked out in `repo`. */
      from: z.string().optional(),
    })
    .optional(),
});

export type WorkDir = z.infer<typeof workDirSchema>;
type Worktree = NonNullable<WorkDir["worktree"]>;
type Settings = Record<string, unknown> | undefined;

interface Place {
  channelId: string;
  parentId?: string | null;
}

/** Where a thread works, once that is settled. Undefined: in its own folder. */
export function readWorkDir(settings: Settings): WorkDir | undefined {
  return workDirSchema.safeParse(settings?.[WORK_DIR_SETTING]).data;
}

/** The settings with this folder, or without one. */
export function withWorkDir(settings: Settings, work: WorkDir | undefined): Record<string, unknown> {
  const { [WORK_DIR_SETTING]: _before, ...others } = settings ?? {};
  return work ? { ...others, [WORK_DIR_SETTING]: work } : others;
}

/** Where a new conversation in this place would work, before the folder is made. */
async function planWorkDir(project: Project, place: Place): Promise<WorkDir> {
  if (!project.worktrees) return { dir: project.dir };
  const { repo, within } = await findRepository(project.dir);
  return worktreeFor(place, repo, within);
}

async function worktreeFor({ channelId, parentId }: Place, repo: string, within: string, from?: string): Promise<WorkDir> {
  const root = await freeRoot(repo, path.join(sdkSessionDir(channelId, parentId), "worktrees", safeSegment(path.basename(repo))));
  // Not the thread's id: a branch can end up on a public server.
  const branch = `thread/${createHash("sha256").update(channelId).digest("hex").slice(0, 10)}`;
  return { dir: path.join(root, within), worktree: { repo, root, branch, ...(from ? { from } : {}) } };
}

/**
 * The thread's worktree of this repository, or where it can go. An earlier project
 * can have had the same name, and its worktree stays.
 */
async function freeRoot(repo: string, wanted: string): Promise<string> {
  for (let n = 1; ; n++) {
    const root = n === 1 ? wanted : `${wanted}-${n}`;
    if (!existsSync(root) || opening.has(openingKey({ repo, root })) || (await reconnect(repo, root))) return root;
  }
}

/** Worktrees being made. Two sessions of one thread can overlap, right after a `/clear`. */
const opening = new Map<string, Promise<boolean>>();
const openingKey = ({ repo, root }: Pick<Worktree, "repo" | "root">): string => `${repo}\n${root}`;

/** Make sure the folder is there. `made` when it had to be made. */
async function open(work: WorkDir): Promise<{ work: WorkDir; made: boolean }> {
  const { dir, worktree } = work;
  const made = worktree ? await openOnce(worktree) : false;
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`The project folder \`${dir}\` is not there. Put it back, or use \`/config set-project\` and then \`/clear\` here.`);
  }
  if (!worktree) return { work, made };
  // The agent may have renamed its branch. Empty while none is checked out.
  const branch = (await git(worktree.root, "branch", "--show-current").catch(() => "")) || worktree.branch;
  return { work: { dir, worktree: { ...worktree, branch } }, made };
}

async function openOnce(worktree: Worktree): Promise<boolean> {
  const key = openingKey(worktree);
  const running = opening.get(key) ?? openWorktree(worktree);
  opening.set(key, running);
  try {
    return await running;
  } finally {
    opening.delete(key);
  }
}

async function openWorktree(worktree: Worktree): Promise<boolean> {
  const { repo, root } = worktree;
  try {
    if (existsSync(root)) {
      if (await reconnect(repo, root)) return false;
      throw new Error("something else is in its place");
    }
    // Someone deleted the folder. Git still has it on record and would refuse, and
    // the record also says what was checked out: a branch the agent renamed, or
    // commits that are on no branch.
    const start = await startingPoint(worktree, await recordedWorktrees(repo));
    await git(repo, "worktree", "remove", root).catch(() => {});
    await git(repo, "worktree", "add", ...start);
    return true;
  } catch (err) {
    throw new Error(
      `I could not make a worktree of \`${repo}\` in \`${root}\`: ${err instanceof Error ? err.message : err}. ` +
        "If the project has moved, use `/config set-project` and then `/clear` here.",
    );
  }
}

/** What `git worktree add` is told after its name. */
async function startingPoint({ repo, root, branch, from }: Worktree, records: Recorded[]): Promise<string[]> {
  const last = recordOf(root, records);
  if (last?.head && !last.branch) return ["--detach", root, last.head];
  const name = last?.branch ?? branch;
  const exists = (wanted: string) => git(repo, "show-ref", "--verify", `refs/heads/${wanted}`).then(() => true, () => false);
  if (!(await exists(name))) return ["-b", branch, root, from ?? "HEAD"];
  if (!records.some((record) => record !== last && record.branch === name)) return [root, name];
  // Git allows a branch in one place only, and this one is checked out elsewhere:
  // someone is looking at it, or the repository is a copy. Go on from it.
  let n = 2;
  while (await exists(`${branch}-${n}`)) n++;
  return ["-b", `${branch}-${n}`, root, name];
}

/** A worktree as git has it on record, also when its folder is gone. */
interface Recorded {
  place: string;
  /** The commit that is checked out. */
  head?: string;
  /** Absent when no branch is. */
  branch?: string;
}

async function recordedWorktrees(repo: string): Promise<Recorded[]> {
  const records = (await git(repo, "worktree", "list", "--porcelain")).split("\n\n").map((record) => record.split("\n"));
  return records.map((lines) => {
    const value = (start: string) => lines.find((line) => line.startsWith(start))?.slice(start.length);
    return { place: resolved(value("worktree ") ?? ""), head: value("HEAD "), branch: value("branch refs/heads/") };
  });
}

const recordOf = (root: string, records: Recorded[]): Recorded | undefined => records.find(({ place }) => place === resolved(root));

/** The real path of a folder that may be gone, as long as the one above it is not. */
function resolved(dir: string): string {
  try {
    return path.join(realpathSync.native(path.dirname(dir)), path.basename(dir));
  } catch {
    return dir;
  }
}

/** Whether a folder is a worktree of this repository, also when the repository was moved. */
async function reconnect(repo: string, root: string): Promise<boolean> {
  if (await isWorktreeOf(repo, root)) return true;
  if (!isCutOff(root)) return false;
  await git(repo, "worktree", "repair").catch(() => {});
  return isWorktreeOf(repo, root);
}

/**
 * Whether a folder is a worktree whose repository is gone from where it was. Only
 * then may git repair the links: it does so for all the worktrees it has on record,
 * and in a copy of a repository those still belong to the original. It would also
 * turn a folder that never was one into a worktree without files.
 */
function isCutOff(root: string): boolean {
  try {
    const [, link] = /^gitdir: (.+)/.exec(readFileSync(path.join(root, ".git"), "utf8")) ?? [];
    return link !== undefined && !existsSync(path.resolve(root, link));
  } catch {
    return false; // no link, or a repository of its own
  }
}

async function isWorktreeOf(repo: string, root: string): Promise<boolean> {
  const shared = (dir: string) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  // The top, because a plain folder inside another checkout answers too.
  const top = await git(root, "rev-parse", "--show-toplevel").catch(() => "");
  return top !== "" && realpathSync.native(top) === realpathSync.native(root) && (await shared(root)) === (await shared(repo));
}

/**
 * The folder a session is to work in, ready for use. `isNew` when the channel
 * should hear about it. Throws, in words for the channel, when it cannot be used:
 * working somewhere else instead could change files nobody meant.
 *
 * Making a worktree can take minutes. When the session was stopped meanwhile
 * (`isWanted`), the choice is not stored, or it would undo a `/clear`.
 */
export async function openWorkDir(place: Place, isWanted: () => boolean = () => true): Promise<{ work?: WorkDir; isNew: boolean }> {
  // An agent with a profile works in its own folder, whatever the channel or the thread had before.
  if (profileAt(place.channelId, place.parentId)) return { isNew: false };
  const settings = getChannelConfig(place.channelId)?.settings;
  const kept = readWorkDir(settings);
  // From before the channel had a project.
  if (!kept && hasUnlimitedConversation(settings)) return { isNew: false };
  const project = readProject(settings) ?? (place.parentId ? readProject(getChannelConfig(place.parentId)?.settings) : undefined);
  const wanted = kept ?? (project && (await planWorkDir(project, place)));
  if (!wanted) return { isNew: false };

  const { work, made } = await open(wanted);
  // As stored, also when the branch has another name by now: the agent is told what
  // is in it, and other instructions would cost the conversation its cache.
  if (kept && !made) return { work: kept, isNew: false };
  if (!isWanted()) return { work, isNew: false };
  setChannelConfig(place.channelId, {
    settings: withWorkDir(getChannelConfig(place.channelId)?.settings, work),
    // So a /clear in the channel finds this thread.
    ...(place.parentId ? { parentId: place.parentId } : {}),
  });
  return { work, isNew: true };
}

/** Let the next conversation here choose its folder again. The folder itself stays. */
export function forgetWorkDir(channelId: string): void {
  const settings = getChannelConfig(channelId)?.settings;
  if (readWorkDir(settings)) setChannelConfig(channelId, { settings: withWorkDir(settings, undefined) });
}

/** The last commit in a worktree. Without a record there is nothing newer than the repository itself. */
async function lastCommit({ repo, root }: Worktree): Promise<string | undefined> {
  return recordOf(root, await recordedWorktrees(repo).catch(() => []))?.head;
}

/**
 * Where a fork of a thread works: the same shared folder, or a worktree of its
 * own that starts from the last commit of the original's. `project`: that of
 * another channel it goes to, which then decides.
 */
export async function forkWorkDir(original: WorkDir | undefined, fork: Place, project?: Project): Promise<WorkDir | undefined> {
  if (project) {
    const planned = await planWorkDir(project, fork);
    if (!planned.worktree || !original?.worktree || original.worktree.repo !== planned.worktree.repo) return planned;
    const { repo, root } = planned.worktree;
    const from = await lastCommit(original.worktree);
    // The original may not have the folder this channel works in.
    const has = from && (await git(repo, "cat-file", "-e", `${from}:${path.relative(root, planned.dir)}`).then(() => true, () => false));
    return has ? { ...planned, worktree: { ...planned.worktree, from } } : planned;
  }
  if (!original?.worktree) return original;
  const { repo, root } = original.worktree;
  return worktreeFor(fork, repo, path.relative(root, original.dir), await lastCommit(original.worktree));
}

/** An error for the channel: folders by name only, because a full path tells who hosts the bot. */
export function withoutPaths(text: string): string {
  // Two levels at least, so that `/clear` stays a command.
  return text
    .replace(/`(\/[^`\n/]+\/[^`\n]+)`|'(\/[^'\n/]+\/[^'\n]+)'/g, (_all, ours?: string, gits?: string) => `\`${path.basename(ours ?? gits ?? "")}\``)
    .replace(/(^|[\s(])(\/[^\s'"`/]+\/[^\s'"`]+)/g, (_all, before: string, dir: string) => before + path.basename(dir));
}

/** In a few words for the channel. */
export function describeWorkDir({ dir, worktree }: WorkDir): string {
  return worktree
    ? `working in a git worktree of \`${path.basename(worktree.repo)}\`, on \`${worktree.branch}\``
    : `working in the project folder \`${path.basename(dir)}\``;
}
