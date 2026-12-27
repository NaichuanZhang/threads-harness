// ---------------------------------------------------------------------------
// A channel's project
//
// A thread normally works in a folder of its own. A channel with a project has a
// folder for all its threads: they work in it together, or each in a git worktree
// of it. `/config set-project` stores it on the channel's settings row. Which
// folder one thread got is in work-dir.ts.
// ---------------------------------------------------------------------------

import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import { DATA_DIR, PROJECT_ROOT } from "../shared/paths.js";
import { git } from "./git.js";
import { isInsideDir, sdkSessionDir } from "./session-dirs.js";

const PROJECT_SETTING = "project";

const projectSchema = z.object({
  dir: z.string().refine((dir) => path.isAbsolute(dir)),
  /** Each thread gets a git worktree of its own instead of the folder itself. */
  worktrees: z.boolean().default(false),
});

export type Project = z.infer<typeof projectSchema>;

type Settings = Record<string, unknown> | undefined;

/** The project of a channel, from its settings row. */
export function readProject(settings: Settings): Project | undefined {
  return projectSchema.safeParse(settings?.[PROJECT_SETTING]).data;
}

/** The settings with this project, or without one. */
export function withProject(settings: Settings, project: Project | undefined): Record<string, unknown> {
  const { [PROJECT_SETTING]: _before, ...others } = settings ?? {};
  return project ? { ...others, [PROJECT_SETTING]: project } : others;
}

/** The folder a channel's threads share when nobody names one. */
export function ownProjectDir(channelId: string): string {
  const dir = path.join(sdkSessionDir(channelId), "project");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A folder as someone typed it. Throws when it could be more than one. */
export function parseProjectDir(typed: string): string {
  const text = typed.trim();
  const dir = text === "~" || text.startsWith("~/") ? path.join(homedir(), text.slice(1)) : text;
  if (!path.isAbsolute(dir)) throw new Error("Give the full path of the folder, such as `/srv/website` or `~/website`.");
  return path.resolve(dir);
}

/** The repository a folder is in, and where in it. Throws when worktrees cannot be made from it. */
export async function findRepository(dir: string): Promise<{ repo: string; within: string }> {
  try {
    const repo = await git(dir, "rev-parse", "--show-toplevel");
    const within = (await git(dir, "rev-parse", "--show-prefix")).replace(/\/$/, "");
    // Also fails without a commit, which a worktree has to start from.
    await git(dir, "cat-file", "-e", `HEAD:${within}`);
    return { repo, within };
  } catch (err) {
    throw new Error(
      `Worktrees need a git repository with the folder in its last commit, and \`${dir}\` is not that ` +
        `(${err instanceof Error ? err.message : err}).`,
    );
  }
}

const USABLE = constants.R_OK | constants.W_OK | constants.X_OK;
const SANDBOX_HINT = "In the Mac sandbox, add the folder to `MAC_SHARE_WRITABLE` first.";

/**
 * Can threads work in this folder? Throws with what is wrong, in words for the
 * person who set it.
 */
export async function checkProject({ dir, worktrees }: Project): Promise<void> {
  let real: string;
  try {
    real = realpathSync.native(dir);
    if (!statSync(real).isDirectory()) throw new Error("not a folder");
    accessSync(real, USABLE);
  } catch {
    throw new Error(`I cannot use \`${dir}\`. It has to be a folder on the machine I run on, which I may write to. ${SANDBOX_HINT}`);
  }
  if (worktrees) {
    await findRepository(dir);
    const history = await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    try {
      accessSync(history, USABLE);
    } catch {
      throw new Error(`I may not write to \`${history}\`, where git keeps the branches of worktrees. ${SANDBOX_HINT}`);
    }
    return;
  }
  const isWorkspace = isInsideDir(realFolder(path.join(DATA_DIR, "sdk", "workspace")), real);
  if (!isWorkspace && isInsideDir(realFolder(PROJECT_ROOT), real)) {
    throw new Error("I run from that folder, so threads must not change it in place. Add `worktrees:True` to give each thread a copy.");
  }
  // In a sandbox the two differ.
  if ([homedir(), userInfo().homedir].some((home) => isInsideDir(real, realFolder(home)))) {
    throw new Error(`\`${dir}\` has your whole home folder in it. Pick a folder for one project.`);
  }
  if (isInsideDir(real, realFolder(PROJECT_ROOT))) {
    throw new Error(`I run from a folder inside \`${dir}\`, and threads must not change that one in place. Pick a folder without it.`);
  }
}

function realFolder(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}
