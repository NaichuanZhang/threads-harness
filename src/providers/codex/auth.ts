// How Codex is signed in. OpenAI's own `codex login` does the signing in, through
// `npm run codex:setup`. Nothing here returns or logs a credential.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderAuth, ProviderStatus } from "../types.js";
import { CODEX_HOME, CODEX_VERSION, codexBinary, installedCodexVersion, reportedCodexVersion } from "./install.js";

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

/** Undefined when this copy of Codex is the version the bot was written for. */
function versionWarning(bin: string): string | undefined {
  const own = Boolean(process.env.CODEX_BIN);
  const version = own ? reportedCodexVersion(bin) : installedCodexVersion();
  if (version === CODEX_VERSION) return undefined;
  const found = `Codex ${version ?? "of an unknown version"}`;
  return own
    ? `CODEX_BIN is ${found}, but this version of the bot expects ${CODEX_VERSION}. Change it to that version, or remove CODEX_BIN and run \`npm run codex:setup\`.`
    : `${found} is installed, but this version of the bot expects ${CODEX_VERSION}. Run \`npm run codex:setup\`.`;
}

export function codexStatus(): ProviderStatus {
  const bin = codexBinary();
  if (!bin) return { summary: "off", warnings: [] };
  const auth = codexAuth();
  const outdated = versionWarning(bin);
  return {
    summary: SUMMARY[auth],
    warnings: [
      ...(auth === "none" ? ["Codex is installed but not signed in, so it only works on a model server. To sign in, run `npm run codex:setup`."] : []),
      ...(outdated ? [outdated] : []),
    ],
  };
}
