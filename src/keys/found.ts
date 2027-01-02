// ---------------------------------------------------------------------------
// Where this bot has keys besides the key box, for /keys. Names and places only
//
// Nobody has to register anything: this looks. So it can miss a file with an odd name, and
// list one that only sounds like it.
// ---------------------------------------------------------------------------

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "dotenv";
import { missingSettings } from "../plugins/settings.js";
import { findPlugins, nameOf } from "../plugins/service.js";
import { readKeys } from "../plugins/store.js";
import { missingVariable } from "../shared/config-variables.js";
import { getAppConfig } from "../shared/config.js";
import { currentEnv, ENV_FILE } from "../shared/current-env.js";
import { DATA_DIR, SKILLS_DIR } from "../shared/paths.js";

export interface Found {
  /** Names in .env that sound like a key. */
  env: string[];
  /** Plugins with the titles of the keys they have. */
  plugins: { name: string; keys: string[] }[];
  /** Files in skills, from the skills folder on. */
  files: string[];
  /** Programs that are signed in on this machine. */
  signIns: string[];
  /** What is needed and not there, with who needs it. */
  missing: { name: string; by: string }[];
}

const SOUNDS_SECRET = /(^|_)(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|COOKIE|CREDENTIALS|WEBHOOK)(_|$)/;
const SECRET_FILE = /^\.env(\..+)?$|(^|[._-])(auth|creds?|credentials?|tokens?|cookies?|secrets?|api[_-]?keys?|keys|mcp_key)(\.(json|txt|env|ya?ml|toml|pem))?$/i;
const NOT_LOOKED_INTO = new Set(["node_modules", ".git", ".replaced", "__pycache__", "venv", ".venv"]);
const DEPTH = 3;
/** Longer ones are data that only has such a name. */
const MOST_BYTES = 200_000;

/** From the home folder on. The bot's agents are signed in with them too. */
const SIGN_INS: [string, string][] = [
  ["Claude", ".claude/.credentials.json"], ["GitHub", ".config/gh/hosts.yml"], ["git", ".git-credentials"], ["AWS", ".aws/credentials"], ["SSH", ".ssh/id_ed25519"], ["SSH", ".ssh/id_rsa"],
  ["Google Cloud", ".config/gcloud/application_default_credentials.json"], ["npm", ".npmrc"], ["Docker", ".docker/config.json"], ["Cloudflare", ".config/.wrangler/config/default.toml"],
];

/** Undefined when it is not there or may not be looked at. */
function attempt<T>(look: () => T): T | undefined {
  try {
    return look();
  } catch {
    return undefined;
  }
}

function secretFiles(dir: string, depth = DEPTH): string[] {
  return (attempt(() => readdirSync(dir, { withFileTypes: true })) ?? []).flatMap((one) => {
    const full = path.join(dir, one.name);
    if (one.isDirectory()) return depth > 0 && !NOT_LOOKED_INTO.has(one.name) ? secretFiles(full, depth - 1) : [];
    if (!one.isFile() || !SECRET_FILE.test(one.name)) return [];
    const size = attempt(() => statSync(full).size) ?? 0;
    return size > 0 && size <= MOST_BYTES ? [full] : [];
  });
}

const namesInEnv = (): string[] => Object.entries(attempt(() => parse(readFileSync(ENV_FILE))) ?? {}).flatMap(([name, value]) => (value && SOUNDS_SECRET.test(name) ? [name] : [])).sort();

function inPlugins(): Pick<Found, "plugins" | "missing"> {
  const all = attempt(findPlugins) ?? [];
  return {
    plugins: all.flatMap((one) => {
      const keys = Object.keys(attempt(() => readKeys(one.id)) ?? {}).map((name) => one.plugin?.settings[name]?.title ?? name);
      return keys.length > 0 ? [{ name: nameOf(one), keys }] : [];
    }),
    missing: all.flatMap((one) => (one.entry.on && one.plugin ? missingSettings(one.plugin, one.entry.settings, attempt(() => readKeys(one.id)) ?? {}).map((name) => ({ name, by: `plugin ${nameOf(one)}` })) : [])),
  };
}

/** `${NAME}` in the config that nothing fills. */
function missingInConfig(): Found["missing"] {
  const { mcpServers, modelServers } = getAppConfig();
  const env = currentEnv();
  return [...Object.entries(mcpServers), ...Object.entries(modelServers)].flatMap(([by, entry]) => {
    const name = missingVariable(entry, env);
    return name ? [{ name, by }] : [];
  });
}

export function findKeys(): Found {
  const { plugins, missing } = inPlugins();
  const home = [...SIGN_INS.flatMap(([name, file]) => (existsSync(path.join(homedir(), file)) ? [name] : [])), ...(existsSync(path.join(DATA_DIR, "codex", "home", "auth.json")) ? ["Codex"] : [])];
  return {
    env: namesInEnv(),
    plugins,
    files: secretFiles(SKILLS_DIR).map((file) => path.relative(SKILLS_DIR, file)).sort(),
    signIns: [...new Set(home)],
    missing: [...missingInConfig(), ...missing],
  };
}
