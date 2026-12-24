// ---------------------------------------------------------------------------
// SDK sessions — forking a conversation into a new thread
//
// `/fork` copies a conversation under a new id and hands it to a new thread, so
// both share everything said so far and then go their own way. The provider does
// the copying (AgentProvider.fork); this module holds what is ours: which settings travel with the conversation, the notes file in the new
// folder, and the note that tells the model it is the copy.
//
// Only the conversation is copied, not the files. A session folder can hold
// checkouts and videos, so the fork gets the original's CLAUDE.md and the path
// of the original folder to read from.
//
// No import from session.ts: it imports this file.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AUTO_TITLE_SETTING } from "../shared/thread-title.js";
import { sdkSessionDir } from "./session-dirs.js";

export const FORKED_FROM_SETTING = "forkedFrom";

/** Where a forked thread came from. Stored on the new thread's settings row. */
export interface ForkOrigin {
  channelId: string;
  parentId: string | null;
  /** The original was in the middle of a turn, so the copy ends mid-work. */
  midTurn: boolean;
}

/**
 * Settings for the new thread: the original's choices (model, local mode,
 * progress), with its session identity swapped for the copy's.
 */
export function forkSettings(
  source: Record<string, unknown> | undefined,
  sdkSessionId: string,
  origin: ForkOrigin,
): Record<string, unknown> {
  const next = { ...(source ?? {}) };
  // Belongs to the original thread's own name.
  delete next[AUTO_TITLE_SETTING];
  // The CLI counts a fork's cost from zero, so the original's baseline would
  // be subtracted from an expensive first turn.
  delete next.sdkCostUsd;
  return { ...next, sdkSessionId, [FORKED_FROM_SETTING]: origin };
}

/** Read the origin back from a settings row. */
export function readForkOrigin(
  settings: Record<string, unknown> | undefined,
): ForkOrigin | undefined {
  const raw = settings?.[FORKED_FROM_SETTING] as Partial<ForkOrigin> | undefined;
  if (!raw || typeof raw.channelId !== "string") return undefined;
  return {
    channelId: raw.channelId,
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    midTurn: raw.midTurn === true,
  };
}

/** System prompt section for a forked session. Empty when it is not one. */
export function buildForkPrompt(settings: Record<string, unknown> | undefined): string {
  const origin = readForkOrigin(settings);
  if (!origin) return "";
  const lines = [
    "## This thread is a fork",
    "",
    `The conversation was copied from thread ${origin.channelId}, which carries on by itself.`,
    "Whatever the copied part says about the current channel or working directory describes",
    "the original; yours are the ones given above. Files were not copied. Relative paths in",
    "the copied part are under the original's folder:",
    `  ${sdkSessionDir(origin.channelId, origin.parentId)}`,
    "Read from it freely, but copy a file into your own folder before changing it, and make",
    "a new branch or worktree rather than using one the original has checked out.",
    "Background jobs, subagents, follow-ups and browsers started before the fork belong to",
    "the original and report there.",
  ];
  if (origin.midTurn) {
    lines.push(
      "The original was in the middle of a turn when it was copied and is finishing that work",
      "itself. Do not continue it unless the user asks for it here.",
    );
  }
  return `\n\n${lines.join("\n")}`;
}

/**
 * Start the new thread's CLAUDE.md from the original's, so its goal, decisions
 * and key paths carry over. Never overwrites, and never throws: without it the
 * session just scaffolds an empty one.
 */
export function seedForkNotes(
  origin: ForkOrigin,
  fork: { channelId: string; parentId: string | null; name: string },
): void {
  const from = sdkSessionDir(origin.channelId, origin.parentId);
  const to = sdkSessionDir(fork.channelId, fork.parentId);
  const target = path.join(to, "CLAUDE.md");
  try {
    const source = path.join(from, "CLAUDE.md");
    if (existsSync(target) || !existsSync(source)) return;
    const notes = readFileSync(source, "utf8");
    mkdirSync(to, { recursive: true });
    writeFileSync(
      target,
      [
        `# ${fork.name}`,
        "",
        `- **Session id:** ${fork.channelId}`,
        `- **Parent:** ${fork.parentId || "none"}`,
        "- **Status:** active",
        `- **Forked from:** ${origin.channelId}. Its files stayed in \`${from}\` (read only from here).`,
        "",
        "## Notes",
        "",
        `## Copied from ${origin.channelId} at the fork`,
        "",
        notes.trim(),
        "",
      ].join("\n"),
    );
  } catch (err) {
    console.error(
      `[sdk] could not copy notes from ${from} to ${to}:`,
      err instanceof Error ? err.message : err,
    );
  }
}
