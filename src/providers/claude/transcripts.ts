import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { forkSession } from "@anthropic-ai/claude-agent-sdk";

// ---------------------------------------------------------------------------
// Transcript location
//
// The CLI stores a session's transcript at
// `~/.claude/projects/<project-key>/<session-id>.jsonl`, and derives the
// project key from **cwd**. Per-session cwd therefore moves the key, so a
// session id stored while cwd was the workspace root points at a transcript the
// CLI will no longer look for — the resume fails before the `system/init`
// handshake, and the session starts fresh. `migrateTranscript()` closes that gap.
// ---------------------------------------------------------------------------

/** Where the CLI keeps per-project transcript directories. It inherits the variable. */
export const CLAUDE_PROJECTS_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "projects");

/** Longest key the CLI uses as is. A longer one is cut here and gets a hash. */
const MAX_PROJECT_KEY = 200;

/** The folder with symlinks resolved, or as written when it does not exist. */
function realFolder(cwd: string): string {
  let folder = path.resolve(cwd);
  try {
    folder = realpathSync(folder);
  } catch {
    // Not there yet: the CLI falls back to the path as written too.
  }
  // macOS can hand back decomposed accents, which would each count twice.
  return process.platform === "darwin" ? folder.normalize("NFC") : folder;
}

/** The CLI's own string hash (31-based, 32-bit), in base 36. */
function pathHash(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(hash).toString(36);
}

/**
 * The CLI's project key for a working directory: its real path with everything
 * but letters and digits replaced by `-` (so `/a/my_b` -> `-a-my-b`), cut to
 * 200 characters plus a hash when it is longer.
 *
 * Not a documented contract. A test compares it with the key the SDK hands to a
 * session store, and `claude/session.ts` cross-checks it against the `transcript_path`
 * in `system/init` and warns on a mismatch instead of trusting it blindly.
 */
export function claudeProjectKey(cwd: string): string {
  const folder = realFolder(cwd);
  const key = folder.replace(/[^a-zA-Z0-9]/g, "-");
  return key.length <= MAX_PROJECT_KEY ? key : `${key.slice(0, MAX_PROJECT_KEY)}-${pathHash(folder)}`;
}

/** The transcript directory the CLI will use for a session running in `cwd`. */
export function claudeProjectDir(
  cwd: string,
  projectsRoot: string = CLAUDE_PROJECTS_DIR,
): string {
  return path.join(projectsRoot, claudeProjectKey(cwd));
}

export type TranscriptMigrationStatus =
  /** The destination already has it — nothing to do, the common case. */
  | "already-present"
  /** Found elsewhere and copied into place. */
  | "copied"
  /** Not under any project key: the CLI has already pruned it. */
  | "source-missing"
  /** Something went wrong; the caller carries on and lets the resume fail. */
  | "failed";

export interface TranscriptMigrationResult {
  status: TranscriptMigrationStatus;
  /** Directory the transcript was copied from, when status is "copied". */
  from?: string;
  /** Directory it now lives in, when it is there. */
  to?: string;
  /** Human-readable reason, for "failed". */
  detail?: string;
}

export interface MigrateTranscriptOptions {
  /** The CLI's session id (a UUID), i.e. the `<id>.jsonl` basename. */
  sessionId: string;
  /** The cwd the session is about to run in. */
  toCwd: string;
  /** Injected for tests. Defaults to CLAUDE_PROJECTS_DIR. */
  projectsRoot?: string;
}

/**
 * Make a session's transcript findable from a new cwd.
 *
 * **Copies, never moves.** The project key is derived from an empirically
 * confirmed rule rather than a documented one, so a wrong derivation must not
 * be able to destroy history: leaving the original in place means the worst
 * outcome is a duplicated file, and reverting the cwd change still resumes.
 * Transcripts are small (hundreds of KB) and only the handful the CLI has not
 * yet pruned are ever copied.
 *
 * Subagent transcripts live in a sibling `<session-id>/` directory, so they are
 * copied too — otherwise a resumed session loses its nested agent history.
 *
 * Never throws: a failure here costs at most the resume, which the session
 * already recovers from by clearing the stored id and starting fresh.
 */
export function migrateTranscript(
  options: MigrateTranscriptOptions,
): TranscriptMigrationResult {
  const { sessionId, toCwd } = options;
  const projectsRoot = options.projectsRoot ?? CLAUDE_PROJECTS_DIR;

  // The id becomes a filename, so it must not be able to escape the directory.
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    return { status: "failed", detail: `unsafe session id: ${sessionId}` };
  }

  try {
    const destDir = claudeProjectDir(toCwd, projectsRoot);
    const destFile = path.join(destDir, `${sessionId}.jsonl`);
    if (existsSync(destFile)) {
      return { status: "already-present", to: destDir };
    }

    if (!existsSync(projectsRoot)) {
      return { status: "source-missing" };
    }

    let sourceDir: string | undefined;
    for (const entry of readdirSync(projectsRoot)) {
      const candidateDir = path.join(projectsRoot, entry);
      if (path.resolve(candidateDir) === path.resolve(destDir)) continue;
      if (existsSync(path.join(candidateDir, `${sessionId}.jsonl`))) {
        sourceDir = candidateDir;
        break;
      }
    }
    if (!sourceDir) {
      return { status: "source-missing" };
    }

    mkdirSync(destDir, { recursive: true });
    copyFileSync(
      path.join(sourceDir, `${sessionId}.jsonl`),
      destFile,
    );

    // Subagent transcripts, if this session spawned any.
    const sourceSubagents = path.join(sourceDir, sessionId);
    if (existsSync(sourceSubagents) && statSync(sourceSubagents).isDirectory()) {
      cpSync(sourceSubagents, path.join(destDir, sessionId), {
        recursive: true,
      });
    }

    return { status: "copied", from: sourceDir, to: destDir };
  } catch (err) {
    return {
      status: "failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Copy a conversation under a new id and return that id. Throws when there is
 * no transcript to copy.
 */
export async function forkTranscript(sessionId: string, cwd: string): Promise<string> {
  // The SDK would otherwise search every project folder, where an older copy of
  // the same transcript can be left over (migrateTranscript copies, never moves).
  migrateTranscript({ sessionId, toCwd: cwd });
  return (await forkSession(sessionId, { dir: cwd })).sessionId;
}
