import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Settings exported in a shell must not decide a test: it would pass here and fail in CI.
for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC|CLAUDE|CODEX|SDK|ROUTER|BROWSER|WHISPER_CPP|LOCAL_LLM|GATEWAY|DISCORD|THREAD)_/.test(name)) delete process.env[name];
}

// Nor may the machine's own git settings: a hook that looks for secrets makes each commit take a second.
// The repositories that tests make are thrown away.
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

// Tests write to the database, so they never use the checkout's data/: it may
// belong to a running bot. Set here as well for tests/setup-database.ts, which
// runs in this process.
// The real path, because the SDK files transcripts by it and macOS links /tmp and /var elsewhere.
const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "harness-tests-")));
process.env.DISCORDCLAW_DATA_DIR = dataDir;

export default defineConfig({
  test: {
    // Run tests from the tests/ directory
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/setup-database.ts"],
    setupFiles: ["tests/own-database.ts", "tests/fast-relay.ts"],
    // Never read the real data/config.json: tests must not depend on one deployment
    env: {
      DISCORDCLAW_CONFIG: "/nonexistent/discordclaw-config.json",
      DOTENV_CONFIG_PATH: "/nonexistent/.env",
      HARNESS_TESTS_DIR: dataDir,
    },
    // Increase timeout for integration tests
    testTimeout: 30_000,
    // Use threads (default) for isolation
    pool: "threads",
  },
});
