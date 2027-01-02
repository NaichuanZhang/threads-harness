// ---------------------------------------------------------------------------
// The key box: the keys that the operator gave in Discord, with /keys or when an agent asked
//
// data/keys/keys.json, mode 0600 and in plain text. Agents run as the bot's user, so
// encrypting it here would keep nothing from them: the key to it would lie beside it. What
// decides who gets one is whether it is handed out. "Only the bot" means not handed out,
// and not that an agent which goes looking cannot find it.
//
// A key in here comes before one of the same name in .env.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { readJson, writeJson } from "../shared/json-file.js";
import { DATA_DIR } from "../shared/paths.js";

export const KEYS_FILE = path.join(DATA_DIR, "keys", "keys.json");

const key = z.object({
  value: z.string().min(1),
  /** Whether agents have it in their environment. Otherwise it is for the bot alone, such as that of a model server. */
  agents: z.boolean(),
  /** When it was given. */
  at: z.number(),
});
export type Key = z.infer<typeof key>;
const box = z.record(z.string(), key);

/** What the last part of a key's name says. Anything else steers programs: PATH, NODE_OPTIONS, HTTPS_PROXY. */
const KINDS = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASS", "PIN", "AUTH", "COOKIE", "CREDENTIALS", "DSN", "WEBHOOK", "ID", "USER", "USERNAME", "EMAIL", "LOGIN", "ACCOUNT", "URL"];
const SHAPE = new RegExp(`^[A-Z][A-Z0-9_]*_(${KINDS.join("|")})$`);
const MOST_NAME = 64;
/** The bot reads these when it starts, or they decide where an agent sends what it knows. */
const OF_THE_BOT = /^(DISCORD|ANTHROPIC|CLAUDE|SDK|TH|LOCAL_LLM|ROUTER|BROWSER|MAC|CODEX|GATEWAY|OPERATOR|AWS_BEARER)_|_(BASE|INDEX|REGISTRY|PROXY)_URL$/;
const MOST_VALUE = 8000;

/** Why a key cannot have this name, in words for people and agents. */
export function nameProblem(name: string): string | undefined {
  if (OF_THE_BOT.test(name)) return `${name} is a setting of the bot itself, which stays in .env`;
  if (name.length > MOST_NAME || !SHAPE.test(name)) return `A key's name is in capitals and says at its end what it is, such as OPENAI_API_KEY, GITHUB_TOKEN or STRAVA_CLIENT_SECRET (at most ${MOST_NAME} characters)`;
  return undefined;
}

/** What somebody pasted, without what often comes along: the name, quotes, empty lines. Throws with a reason for people. */
export function valueFrom(name: string, typed: string): string {
  const value = typed.trim().replace(new RegExp(`^(export\\s+)?${name}\\s*=\\s*`), "").replace(/^(["'])([^]*)\1$/, "$2").trim();
  if (!value) throw new Error("Nothing was entered");
  if (value.length > MOST_VALUE || value.includes("\0")) throw new Error(`That is no key: it has more than ${MOST_VALUE} characters or one that no key has`);
  return value;
}

/** One long word with letters and digits that is no address or path: what somebody pastes when they are asked for a key. */
export const looksLikeKey = (text: string): boolean => /^(?=.*\d)(?=.*[A-Za-z])[^\s/]{20,}$/.test(text.trim());

/** Throws while the file cannot be read: a change would throw away what is in it. */
export const allKeys = (): Record<string, Key> => readJson(KEYS_FILE, box, {});

export const saveKey = (name: string, value: string, agents: boolean): void => writeJson(KEYS_FILE, { ...allKeys(), [name]: { value, agents, at: Date.now() } });

/** Who gets one that is there already. */
export function handOut(name: string, agents: boolean): void {
  const all = allKeys();
  const one = all[name];
  if (one) writeJson(KEYS_FILE, { ...all, [name]: { ...one, agents } });
}

/** False when there was none. */
export function removeKey(name: string): boolean {
  const { [name]: gone, ...others } = allKeys();
  if (gone) writeJson(KEYS_FILE, others);
  return gone !== undefined;
}

let saidProblem: string | undefined;

/** Like allKeys(), for those who go on without: a broken file must not stop a conversation. */
function readable(): Record<string, Key> {
  try {
    const all = allKeys();
    saidProblem = undefined;
    return all;
  } catch (err) {
    const { message } = err as Error;
    if (message !== saidProblem) console.error(`[keys] ${message}. Nobody gets a key from it meanwhile`);
    saidProblem = message;
    return {};
  }
}

/** For the bot itself. */
export const keyValues = (): Record<string, string> => Object.fromEntries(Object.entries(readable()).map(([name, { value }]) => [name, value]));

/** For an agent's environment. Undefined takes out what .env has under that name. */
export const keysForAgents = (): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(readable()).map(([name, { value, agents }]) => [name, agents ? value : undefined]));

/** Another one after every change. */
export const keysVersion = (): string => createHash("sha256").update(JSON.stringify(readable())).digest("base64url");
