// ---------------------------------------------------------------------------
// The files of a folder that a stranger made
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { isInsideDir } from "../sdk/session-dirs.js";

export const MOST_FILES = 500;
export const MOST_BYTES = 20 * 1024 * 1024;

export interface FileFound {
  /** Relative to the folder, with `/`. */
  path: string;
  bytes: number;
}

/** All files, sorted. Throws when there is too much or a link leads out of the folder. */
export function filesOf(dir: string): FileFound[] {
  const base = realpathSync.native(dir);
  const files: FileFound[] = [];
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const full = path.join(folder, name);
      const relative = path.relative(base, full).split(path.sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() && !leadsInside(base, full)) throw new Error(`${relative} is a link out of the folder`);
      if (stat.isDirectory()) walk(full);
      else files.push({ path: relative, bytes: stat.size });
      if (files.length > MOST_FILES) throw new Error(`More than ${MOST_FILES} files`);
    }
  };
  walk(base);
  if (bytesOf(files) > MOST_BYTES) throw new Error(`Larger than ${MOST_BYTES / 1024 / 1024} MB`);
  return files;
}

export const bytesOf = (files: readonly FileFound[]): number => files.reduce((sum, { bytes }) => sum + bytes, 0);

/** An absolute link breaks as soon as the folder moves, and one to nothing could lead anywhere later. */
function leadsInside(base: string, link: string): boolean {
  if (path.isAbsolute(readlinkSync(link))) return false;
  try {
    return isInsideDir(base, realpathSync.native(link));
  } catch {
    return false;
  }
}

/** Changes when a name, a content, a link or an executable bit does. */
export function fingerprintOf(dir: string): string {
  const hash = createHash("sha256");
  for (const { path: file } of filesOf(dir)) {
    const full = path.join(dir, file);
    const stat = lstatSync(full);
    const content = stat.isSymbolicLink() ? readlinkSync(full) : readFileSync(full);
    hash.update(`${file}\0${stat.isSymbolicLink() ? "link" : stat.mode & 0o100 ? "program" : "file"}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex");
}
