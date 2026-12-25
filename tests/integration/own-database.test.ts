// tests/own-database.ts at work.
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { getConfig, getDb, setConfig } from "../../src/db/index.js";
import { DATA_DIR } from "../../src/shared/paths.js";

it("gives each test file a database of its own, ready to use", () => {
  expect(dirname(DATA_DIR)).toBe(process.env.HARNESS_TESTS_DIR);
  expect(dirname(getDb().name)).toBe(DATA_DIR);
  setConfig("selected_model", "only-here");
  expect(getConfig("selected_model")).toBe("only-here");
});
