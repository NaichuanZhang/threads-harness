// Entry point of `npm run setup`. The steps are in run.ts.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { terminalPrompts } from "./prompts.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Setup asks questions, so it needs a terminal. To do it by hand, see docs/configuration.md.");
  process.exit(1);
}

const shellEnv = { ...process.env };
// Before the modules that read it: DISCORDCLAW_DATA_DIR and DISCORDCLAW_CONFIG can be set there.
loadEnv({ path: join(ROOT, ".env") });
const { getConfigPath } = await import("../shared/config.js");
const { runSetup } = await import("./run.js");
const { whisperCpp } = await import("./transcription.js");

const prompts = terminalPrompts(() => {
  console.log("\nStopped. Run npm run setup to go on.");
  process.exit(130);
});
try {
  await runSetup({
    prompts,
    fetch,
    paths: {
      env: join(ROOT, ".env"),
      envTemplate: join(ROOT, ".env.example"),
      config: getConfigPath(),
      configTemplate: join(ROOT, "config.example.json"),
    },
    shellEnv,
    transcriber: whisperCpp(ROOT),
  });
} catch (err) {
  console.error(`\n${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  prompts.close();
}
