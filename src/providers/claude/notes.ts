// Which notes (CLAUDE.md, .claude/rules) a conversation gets.
//
// The CLI reads them from every folder between a session's and the root. Only the
// workspace's are meant for it: the checkout's are ~80 KB for people changing the
// bot, and a home folder's .claude/ holds the private rules of the person hosting it.

import { realpathSync } from "node:fs";
import type { StartOptions } from "../types.js";

/** The folder with links followed, or as written when it is not there: the SDK then says so. */
export function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** Where a conversation is, as far as its notes are concerned. */
export type NotePlaces = Pick<StartOptions, "workspace" | "cwd" | "leftChannel" | "foreignNotes">;

/**
 * What goes into `claudeMdExcludes`: every note and rule outside the workspace and
 * the folder it works in, and those of a channel it has left. The project of that
 * channel can be in the channel's folder, and a fork can still work there. The same
 * goes for folders whose notes are for others.
 */
export function unwantedNotes({ workspace, cwd, leftChannel, foreignNotes = [] }: NotePlaces): string[] {
  const outside = `!{${[workspace, cwd].map(asPattern).join(",")}}/**`;
  const others = [...(leftChannel ? [leftChannel] : []), ...foreignNotes].map(asPattern);
  return [outside, ...others.flatMap((folder) => [`${folder}/*`, `${folder}/.claude/**`])];
}

/**
 * A folder as a pattern for the CLI, which compares real paths, so a link on the way
 * is followed first. What is not a plain character becomes `*`, which stays within
 * one folder name: it can mean something in a pattern, as two dots do, and the CLI
 * has no way to escape it.
 */
const asPattern = (folder: string): string => realFolder(folder).normalize("NFC").replace(/(?:[^\w /.-]|\.{2,})+/g, "*");
