import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Run tests from the tests/ directory
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/setup-database.ts"],
    // Never read the real data/config.json: tests must not depend on one deployment
    env: { DISCORDCLAW_CONFIG: "/nonexistent/discordclaw-config.json" },
    // Increase timeout for integration tests
    testTimeout: 30_000,
    // Use threads (default) for isolation
    pool: "threads",
  },
});
