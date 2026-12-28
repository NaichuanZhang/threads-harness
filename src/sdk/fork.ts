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
// of the original folder to read from. In a channel with a project both work in
// the project folder, or the fork gets a worktree of its own (forkWorkDir).
//
// No import from session.ts: it imports this file.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AUTO_TITLE_SETTING } from "../shared/thread-title.js";
import { withoutAside } from "./conversations.js";
import { sdkSessionDir } from "./session-dirs.js";
import { readWorkDir, type WorkDir } from "./work-dir.js";

export const FORKED_FROM_SETTING = "forkedFrom";

/** Where a forked thread came from. Stored on the new thread's settings row. */
export interface ForkOrigin {
  channelId: string;
  parentId: string | null;
  /** Where it worked, when that was not its own folder. */
  dir?: string;
  /** The copy went to another channel. */
  moved?: boolean;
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
  // What agents count for a fork starts from zero, so the original's baseline would be
  // subtracted from an expensive first turn. Its other conversations are not copied:
  // two threads must not go on with the same one.
  const { [AUTO_TITLE_SETTING]: _title, sdkCostUsd: _cost, ...others } = source ?? {};
  return { ...withoutAside(others), sdkSessionId, [FORKED_FROM_SETTING]: origin };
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
    ...(typeof raw.dir === "string" ? { dir: raw.dir } : {}),
    ...(raw.moved === true ? { moved: true } : {}),
    midTurn: raw.midTurn === true,
  };
}

/** The same for a fork that works in the project of another channel. */
function filesElsewhere(origin: ForkOrigin, { worktree }: WorkDir): string[] {
  const own = sdkSessionDir(origin.channelId, origin.parentId);
  return [
    "Whatever the copied part says about the current channel, project or working directory",
    "describes the original; yours are the ones given above. The same goes for project notes",
    "in it, such as a CLAUDE.md or AGENTS.md.",
    worktree?.from
      ? "Your worktree starts from the last commit in the original's. What was not committed there is missing from yours."
      : "Files were not copied.",
    "Relative paths in the copied part are under the original's folder:",
    `  ${origin.dir ?? own}`,
    ...(origin.dir ? [`Its own notes and uploads are in ${own}.`] : []),
    "Read from there freely, but do not change anything there.",
  ];
}

/** What the fork has to know about the files the copied conversation is about. */
function forkFiles(origin: ForkOrigin, work: WorkDir | undefined): string[] {
  const own = sdkSessionDir(origin.channelId, origin.parentId);
  if (origin.moved && work && work.dir !== origin.dir) return filesElsewhere(origin, work);
  if (work && !work.worktree) {
    return [
      "Whatever the copied part says about the current channel describes the original; yours is",
      "the one given above. Both threads work in the same folder, so what one changes the other",
      `sees. The original's own notes and uploads are in ${own}.`,
    ];
  }
  const start = [
    "Whatever the copied part says about the current channel or working directory describes",
    "the original; yours are the ones given above.",
  ];
  const care = [
    "Read from it freely, but copy a file into your own folder before changing it, and make",
    "a new branch or worktree rather than using one the original has checked out.",
  ];
  if (!work) return [...start, "Files were not copied. Relative paths in", "the copied part are under the original's folder:", `  ${origin.dir ?? own}`, ...care];
  return [
    ...start,
    "Your worktree starts from the last commit in the original's. What was not committed there is",
    "missing from yours. Relative paths in the copied part are under the original's worktree:",
    `  ${origin.dir ?? own}`,
    `Its own notes and uploads are in ${own}. Read from both freely, but do not change anything there.`,
  ];
}

/** System prompt section for a forked session. Empty when it is not one. */
export function buildForkPrompt(settings: Record<string, unknown> | undefined): string {
  const origin = readForkOrigin(settings);
  if (!origin) return "";
  const lines = [
    "## This thread is a fork",
    "",
    `The conversation was copied from thread ${origin.channelId}, which carries on by itself.`,
    ...(origin.moved
      ? [
          "That thread is in another channel. What that channel's instructions and notes say no",
          "longer applies: follow those of this channel.",
        ]
      : []),
    ...forkFiles(origin, readWorkDir(settings)),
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
