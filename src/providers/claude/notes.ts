// Which notes (CLAUDE.md, .claude/rules) a conversation gets.
//
// The CLI reads them from every folder between a session's and the root. Only the
// workspace's are meant for it: the checkout's are ~80 KB for people changing the
// bot, and a home folder's .claude/ holds the private rules of the person hosting it.

import { realpathSync } from "node:fs";

/** The folder with links followed, or as written when it is not there: the SDK then says so. */
export function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/**
 * A `claudeMdExcludes` pattern for every note and rule outside these folders.
 *
 * The CLI compares real paths, so a link on the way is followed first. What is
 * not a plain character becomes `*`, which stays within one folder name: it can
 * mean something in a pattern, as two dots do, and the CLI has no way to escape it.
 */
export function notesOutside(folders: string[]): string {
  const real = folders.map((folder) =>
    realFolder(folder).normalize("NFC").replace(/(?:[^\w /.-]|\.{2,})+/g, "*"),
  );
  return `!{${real.join(",")}}/**`;
}
