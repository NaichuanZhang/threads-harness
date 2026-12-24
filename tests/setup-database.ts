// Runs once, before any test file. The test data dir starts empty, and when the
// test files all create the database at the same moment one can fail with "database is locked".
import { rmSync } from "node:fs";
import { getDb, initDb } from "../src/db/index.js";
import { DATA_DIR } from "../src/shared/paths.js";

export default function setup(): () => void {
  initDb();
  getDb().close();
  return () => rmSync(DATA_DIR, { recursive: true, force: true });
}
