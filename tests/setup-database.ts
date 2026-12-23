// Runs once, before any test file. A fresh checkout has no database, and when the
// test files all create it at the same moment one of them can fail with "database is locked".
import { getDb, initDb } from "../src/db/index.js";

export default function setup(): void {
  initDb();
  getDb().close();
}
