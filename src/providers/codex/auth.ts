// How Codex is signed in. OpenAI's own `codex login` does the signing in, through
// `npm run codex:setup`. Nothing here returns or logs a credential.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderAuth, ProviderStatus } from "../types.js";
import { CODEX_HOME, CODEX_VERSION, codexBinary, installedCodexVersion } from "./install.js";

/** Codex keeps its login in a file, never in a system keychain a server may not have. */
export const CODEX_LOGIN_STORE = 'cli_auth_credentials_store="file"';

/** Reads only the kind of sign-in from Codex's login file. "none" when Codex is not installed either. */
export function codexAuth(home: string = CODEX_HOME): ProviderAuth {
  if (!codexBinary()) return "none";
  try {
    const login = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")) as Record<string, unknown>;
    if (login.tokens) return "plan";
    return login.OPENAI_API_KEY ? "api" : "none";
  } catch {
    return "none";
  }
}

const SUMMARY: Record<ProviderAuth, string> = {
  api: "OpenAI API key",
  cloud: "cloud provider",
  plan: "your ChatGPT plan",
  none: "not signed in",
};

export function codexStatus(): ProviderStatus {
  if (!codexBinary()) return { summary: "off", warnings: [] };
  const auth = codexAuth();
  const installed = installedCodexVersion();
  const outdated = !process.env.CODEX_BIN && installed !== CODEX_VERSION;
  return {
    summary: SUMMARY[auth],
    warnings: [
      ...(auth === "none" ? ["Codex is installed but not signed in. Run `npm run codex:setup`."] : []),
      ...(outdated ? [`Codex ${installed} is installed, but this version of the bot expects ${CODEX_VERSION}. Run \`npm run codex:setup\`.`] : []),
    ],
  };
}
