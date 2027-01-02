// Small files of the bot's own, which only its user can read.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { DATA_DIR } from "./paths.js";

export function readJson<T>(file: string, schema: z.ZodType<T>, empty: T): T {
  if (!existsSync(file)) return empty;
  try {
    return schema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // Not the error itself: it can quote a key.
    throw new Error(`${path.relative(DATA_DIR, file)} in the data folder cannot be read. Repair or delete it`);
  }
}

/** In one step, so that a crash never leaves half a file. */
export function writeJson(file: string, content: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}`;
  rmSync(temporary, { force: true }); // an old one would keep its permissions
  writeFileSync(temporary, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}
