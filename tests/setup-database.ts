// Runs once, before any test file: creates the empty database that own-database.ts
// copies for each of them, and removes everything at the end.
import { rmSync } from "node:fs";
import { getDb, initDb } from "../src/db/index.js";
import { DATA_DIR } from "../src/shared/paths.js";

export default function setup(): () => void {
  initDb();
  getDb().close();
  return () => rmSync(DATA_DIR, { recursive: true, force: true });
}
