// Where Codex lives.
//
// It is optional and large, so it is not a dependency: `npm run codex:setup`
// installs the pinned version under data/codex and runs OpenAI's own sign-in
// there. It has its own CODEX_HOME, so the operator's personal Codex settings,
// history and login are neither used nor changed.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../shared/paths.js";

/** The app-server protocol is still marked experimental, so the version is fixed. */
export const CODEX_VERSION = "0.180.0";

const VERSION_TIMEOUT_MS = 5_000;

const CODEX_DIR = path.join(DATA_DIR, "codex");
export const CODEX_CLI_DIR = path.join(CODEX_DIR, "cli");
export const CODEX_HOME = path.join(CODEX_DIR, "home");

export function codexBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const bin = env.CODEX_BIN || path.join(CODEX_CLI_DIR, "node_modules", ".bin", "codex");
  return existsSync(bin) ? bin : undefined;
}

/** The version `codex:setup` installed. Undefined without one, as with CODEX_BIN. */
export function installedCodexVersion(dir: string = CODEX_CLI_DIR): string | undefined {
  try {
    const manifest = path.join(dir, "node_modules", "@openai", "codex", "package.json");
    return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/** The version a copy of Codex says it is. Undefined when it does not say. */
export function reportedCodexVersion(bin: string): string | undefined {
  const { stdout } = spawnSync(bin, ["--version"], {
    env: { ...process.env, CODEX_HOME },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: VERSION_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  return /\d+\.\d+\.\d+(-[\w.]+)?/.exec(stdout ?? "")?.[0];
}
