// Files that other users of the machine have no business in: conversations and keys.

import { chmodSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { PROJECT_ROOT, SKILLS_DIR } from "./paths.js";

/** A database, before its first write: SQLite gives the files beside it the mode of this one. */
export function keepPrivate(database: string): void {
  for (const file of [database, `${database}-wal`, `${database}-shm`]) {
    try {
      if (existsSync(file)) chmodSync(file, 0o600);
    } catch (err) {
      console.warn(`[discordclaw] Could not keep ${relative(PROJECT_ROOT, file)} from other users of this machine: ${(err as NodeJS.ErrnoException).code}`);
    }
  }
}

/** 0 when it is not there, or may not even be looked at: it can be a link into a folder that is closed to the bot. */
function modeOf(file: string): number {
  try {
    return statSync(file).mode;
  } catch {
    return 0;
  }
}

/** Files that people write, with keys in them. Only said, because somebody may want it so. */
export function openFileWarnings(files = [process.env.DOTENV_CONFIG_PATH || join(PROJECT_ROOT, ".env"), join(SKILLS_DIR, "mem9", "auth.json")]): string[] {
  return files.flatMap((file) => {
    return modeOf(file) & 0o004 ? [`Every user of this machine can read ${relative(PROJECT_ROOT, file)}, and it holds keys. chmod 600 ${relative(PROJECT_ROOT, file)} changes that`] : [];
  });
}
