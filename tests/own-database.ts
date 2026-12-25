// Runs before each test file, in its worker, and gives the file a data folder with
// a database of its own. Test files run at the same time: on a shared database they
// changed each other's bot-wide settings, and a test failed now and then.
//
// Imports nothing from src/, which reads the folder's path as soon as it loads.
import { copyFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

const shared = process.env.HARNESS_TESTS_DIR;
if (!shared) throw new Error("HARNESS_TESTS_DIR is not set: run the tests with vitest.config.ts");

// A short name, because a unix socket in it may have a path of about 100 characters at most.
const own = mkdtempSync(join(shared, "t"));
copyFileSync(join(shared, "discordclaw.db"), join(own, "discordclaw.db"));
process.env.DISCORDCLAW_DATA_DIR = own;
