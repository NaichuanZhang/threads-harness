// ---------------------------------------------------------------------------
// SDK sessions — per-session folders
//
// Every session owns a folder under the workspace, and the layout mirrors
// Discord's own channel -> thread hierarchy. That folder is also the session's
// cwd, so artifacts land in it by default rather than by discipline, and the
// CLI loads its CLAUDE.md along with the workspace one above it. In a channel
// with a project the cwd is elsewhere (work-dir.ts), and the folder still holds
// the notes and the uploads.
// It is the durable record of the conversation: the CLI prunes its own
// transcripts and a failed resume silently starts a fresh session, at which
// point this folder is all that is left.
//
// Split out of session.ts on purpose. These are pure path helpers, but
// session.ts reaches the database, so importing it drags the whole db module
// graph along — enough to matter in a test worker. attachments.ts avoids the
// same import for the same reason, and derives its path from DATA_DIR too; a
// test pins the two definitions in agreement.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { profileAt } from "../shared/config.js";
import { DATA_DIR } from "../shared/paths.js";

/**
 * Root for per-session folders.
 *
 * Derived from DATA_DIR rather than imported from session.ts, per the note
 * above. A test asserts this stays equal to `<SDK_WORKSPACE_DIR>/sessions`.
 */
export const SDK_SESSIONS_DIR = path.join(DATA_DIR, "sdk", "workspace", "sessions");

/** The folder all of it is in, as far up as notes for an agent count. */
export const SDK_WORKSPACE_DIR = path.dirname(SDK_SESSIONS_DIR);

/** The folders of places with a profile. */
const SDK_PROFILES_DIR = path.join(SDK_WORKSPACE_DIR, "profiles");

/**
 * One path segment, safe to join. Discord ids are numeric snowflakes, but this
 * also takes cron and test ids (`chan-1`, `dm-1`) — so the rule is an allowlist
 * rather than digits-only, which would collapse `chan-1` and `dm-1` onto the
 * same folder. Everything outside [A-Za-z0-9_-] becomes `_`, which also makes
 * `.`/`..` traversal impossible.
 */
export function safeSegment(id: string): string {
  const cleaned = id.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
  return cleaned.length > 0 ? cleaned : "unknown";
}

/**
 * The folder a session owns, mirroring Discord's channel -> thread hierarchy.
 *
 * A thread is keyed by its *own* snowflake (see `SdkChannelTarget.id`), and
 * snowflakes are globally unique — so a flat `sessions/<id>` would never
 * collide, and a composite `<parent>-<child>` name would buy nothing while
 * making the id harder to paste back into a Discord URL. The parent id is used
 * for *nesting* instead, so a channel's work and its threads' work group
 * together the way settings and `/clear` already resolve thread-then-parent.
 *
 * No parent (a text channel, a DM, a group DM) stays flat at the top level.
 *
 * A place with a profile has its folder elsewhere, see `profiles` in the config.
 */
export function sdkSessionDir(
  channelId: string,
  parentId?: string | null,
): string {
  const own = safeSegment(channelId);
  // Not where a session without limits has worked: its notes and files are not for this one.
  const profile = profileAt(channelId, parentId);
  if (profile) return path.join(SDK_PROFILES_DIR, profile.name, own);
  if (!parentId || parentId.trim().length === 0) {
    return path.join(SDK_SESSIONS_DIR, own);
  }
  return path.join(SDK_SESSIONS_DIR, safeSegment(parentId), "threads", own);
}

/**
 * Is `child` the directory `parent`, or something inside it?
 *
 * The separator in the prefix is the whole point: a plain `startsWith` would
 * also match a *sibling* whose name merely begins with the parent's, so
 * `<workspace>-old` would look like it lived inside `<workspace>`.
 */
export function isInsideDir(parent: string, child: string): boolean {
  const root = path.resolve(parent);
  const resolved = path.resolve(child);
  return resolved === root || resolved.startsWith(root + path.sep);
}

/**
 * Marks an agent's process as one of this bot's. A session in a project folder
 * cannot be told by its folder: the person hosting the bot may run the same
 * program there. Plain characters, because it is looked for in a process list.
 */
export function workspaceMark(workspace: string): string {
  let real = workspace;
  try {
    real = realpathSync.native(workspace);
  } catch {
    // Not there yet, so nothing has been started from it either.
  }
  return `discordclaw-${createHash("sha256").update(real).digest("hex").slice(0, 16)}`;
}

/**
 * Where a session's Discord attachments are downloaded.
 *
 * Inside the session folder, so an upload lands next to the work it belongs to
 * and the 24h pruner is scoped to one conversation instead of a shared inbox.
 */
export function sdkSessionInboxDir(
  channelId: string,
  parentId?: string | null,
): string {
  return path.join(sdkSessionDir(channelId, parentId), "inbox");
}

/**
 * Create the folder a session owns, and seed its CLAUDE.md if absent.
 *
 * An existing file is never overwritten — it holds notes we must not clobber.
 * Failure is non-fatal: a session that cannot write its folder still runs.
 */
export function ensureSdkSessionDir(
  channelId: string,
  parentId?: string | null,
  channelName?: string,
): string {
  const dir = sdkSessionDir(channelId, parentId);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (profileAt(channelId, parentId)) return dir; // it gets no notes
    const claudeMd = path.join(dir, "CLAUDE.md");
    if (!existsSync(claudeMd)) {
      writeFileSync(claudeMd, sessionClaudeMd(channelId, parentId, channelName));
    }
  } catch (err) {
    console.error(
      `[sdk] could not scaffold session folder ${dir}:`,
      err instanceof Error ? err.message : err,
    );
  }
  return dir;
}

/** In notes that an app wrote. They are there to be read, so an agent that does not load them by itself is told. */
const FROM_APP = "<!-- From the app that opened this thread. -->";

/**
 * The first notes of a thread that an app opened. False: its agent has some already, and those stay.
 * Throws when they cannot be written.
 */
export function seedNotes(channelId: string, parentId: string, channelName: string, notes: string): boolean {
  const dir = sdkSessionDir(channelId, parentId);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "CLAUDE.md");
  const empty = sessionClaudeMd(channelId, parentId, channelName);
  const now = existsSync(file) ? readFileSync(file, "utf8") : empty;
  if (now.includes(FROM_APP)) return true;
  // The bot makes an empty one when somebody writes there first. The name can be another one by then.
  const withoutName = (text: string) => text.slice(text.indexOf("\n"));
  if (withoutName(now) !== withoutName(empty)) return false;
  writeFileSync(file, `${now}\n${FROM_APP}\n${notes}\n`);
  return true;
}

export function hasNotesFromApp(dir: string): boolean {
  try {
    return readFileSync(path.join(dir, "CLAUDE.md"), "utf8").includes(FROM_APP);
  } catch {
    return false;
  }
}

/**
 * Seed contents for a session's CLAUDE.md. The heading carries the human label
 * because that is the one thing that can be renamed in Discord — the ids below
 * it cannot, which is why the folder is named after them.
 */
function sessionClaudeMd(
  channelId: string,
  parentId?: string | null,
  channelName?: string,
): string {
  return [
    `# ${channelName?.trim() || channelId}`,
    "",
    `- **Session id:** ${channelId}`,
    `- **Parent:** ${parentId || "none"}`,
    "- **Status:** active",
    "- **Goal:** _not recorded yet_",
    "",
    "## Key paths",
    "",
    "## Notes",
    "",
    "<!-- Scaffolded by the SDK session. Keep Status current and log decisions",
    "     here as you go: this file outlives the transcript. It is loaded all the",
    "     time, so keep it short, with details in files of their own. -->",
    "",
  ].join("\n");
}
