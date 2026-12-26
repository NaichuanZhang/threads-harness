// ---------------------------------------------------------------------------
// Which files a session edits
//
// Seen from its agent's calls of the edit tools, so that another thread can ask
// who changed a file. What a shell command changes is not seen.
// ---------------------------------------------------------------------------

import { realpathSync } from "node:fs";
import path from "node:path";
import { forgetFileEdit, recordFileEdit } from "../db/file-edits.js";
import { isInsideDir, SDK_SESSIONS_DIR } from "./session-dirs.js";
import type { WorkDir } from "./work-dir.js";

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

interface ToolCall { id?: string; name: string; input?: Record<string, unknown> }

/** Where the session is, and the folder its agent works in. */
export interface EditingSession {
  channelId: string;
  parentId?: string | null;
  guildId?: string | null;
  cwd: string;
  work?: WorkDir;
}

/** The files a tool call edits, as the agent named them. */
function editedFiles({ name, input = {} }: ToolCall): string[] {
  if (!EDIT_TOOLS.has(name)) return [];
  const named = Array.isArray(input.file_paths) ? input.file_paths : [input.file_path ?? input.notebook_path];
  return named.filter((file): file is string => typeof file === "string" && file !== "");
}

/** Without links, also when the end of the path does not exist yet. */
function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const above = path.dirname(file);
    return above === file ? file : path.join(realPath(above), path.basename(file));
  }
}

/**
 * One name for a file, whoever asks. In a thread's worktree it is the file's place
 * in the project itself, so that threads with a worktree each talk about the same one.
 */
export function canonicalPath(file: string, cwd: string, work?: WorkDir): string {
  const real = realPath(path.resolve(cwd, file));
  if (!work?.worktree) return real;
  const root = realPath(work.worktree.root);
  return isInsideDir(root, real) ? path.join(realPath(work.worktree.repo), path.relative(root, real)) : real;
}

/** Notes and scratch files of a session, which are nobody else's business. A project can be in there too. */
function isOwnNote(file: string, { cwd, work }: EditingSession): boolean {
  const real = realPath(path.resolve(cwd, file));
  const inProject = work !== undefined && isInsideDir(realPath(work.worktree?.root ?? work.dir), real);
  return !inProject && isInsideDir(realPath(SDK_SESSIONS_DIR), real);
}

/** Note what a tool call edits. Never throws: a turn does not depend on it. */
export function noteFileEdits(call: ToolCall, session: EditingSession): void {
  try {
    const files = editedFiles(call).filter((file) => !isOwnNote(file, session));
    const paths = [...new Set(files.map((file) => canonicalPath(file, session.cwd, session.work)))];
    if (paths.length > 0) recordFileEdit({ ...session, paths, toolId: call.id });
  } catch (err) {
    console.error(`[sdk] could not note an edit in ${session.channelId}:`, err instanceof Error ? err.message : err);
  }
}

/** The tool call failed, so nothing was edited. */
export function dropFileEdits(channelId: string, toolId: string | undefined): void {
  if (!toolId) return;
  try {
    forgetFileEdit(channelId, toolId);
  } catch (err) {
    console.error(`[sdk] could not take back an edit in ${channelId}:`, err instanceof Error ? err.message : err);
  }
}
