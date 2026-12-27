// Install the pinned Codex under data/codex and sign it in.
//
//   npm run codex:setup                                        sign in with ChatGPT
//   printenv OPENAI_API_KEY | npm run codex:setup -- --api-key  use an API key
//   npm run codex:setup -- --login                              sign in again
//   npm run codex:setup -- --no-login                           only install it, for a model server of your own
//
// The sign-in is OpenAI's own. It shows a code to enter in a browser on any
// device, so it also works on a server.

import "dotenv/config";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { CODEX_LOGIN_STORE, codexAuth } from "../src/providers/codex/auth.js";
import { CODEX_CLI_DIR, CODEX_HOME, CODEX_VERSION, codexBinary, installedCodexVersion } from "../src/providers/codex/install.js";

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const { status, error } = spawnSync(command, args, { stdio: "inherit", env });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} failed`);
}

function main(options: string[]): void {
  if (!process.env.CODEX_BIN && installedCodexVersion() !== CODEX_VERSION) {
    console.log(`Installing Codex ${CODEX_VERSION} (about 380 MB)...`);
    mkdirSync(CODEX_CLI_DIR, { recursive: true });
    const flags = ["--no-audit", "--no-fund", "--ignore-scripts"];
    run("npm", ["install", "--prefix", CODEX_CLI_DIR, ...flags, `@openai/codex@${CODEX_VERSION}`]);
  }
  const bin = codexBinary();
  if (!bin) throw new Error("Codex is not where it should be. Check CODEX_BIN.");

  if (options.includes("--no-login")) {
    console.log("\nCodex is installed. It can run on the `openai-responses` servers under `modelServers` in data/config.json.");
    return;
  }

  // The login file in here is as good as a password.
  mkdirSync(CODEX_HOME, { recursive: true });
  chmodSync(CODEX_HOME, 0o700);

  const apiKey = options.includes("--api-key");
  if (codexAuth() === "none" || apiKey || options.includes("--login")) {
    const how = apiKey ? "--with-api-key" : "--device-auth";
    run(bin, ["login", "-c", CODEX_LOGIN_STORE, how], { ...process.env, CODEX_HOME });
  }
  const auth = codexAuth();
  if (auth === "none") throw new Error("Codex is still not signed in.");
  console.log(`\nCodex is ready, on your ${auth === "plan" ? "ChatGPT plan" : "OpenAI API key"}. Start a thread with [codex], or use /model set.`);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
