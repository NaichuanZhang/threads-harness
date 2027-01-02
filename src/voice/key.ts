// The key for voice calls: the one the operator gave with /voice setup, or else the one
// in the key box or .env. It has a file of its own because the bot cannot write .env everywhere: on a
// Mac the sandbox keeps it from doing so.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { currentEnv } from "../shared/current-env.js";
import { DATA_DIR } from "../shared/paths.js";
import { Realtime } from "./realtime.js";

const FILE = path.join(DATA_DIR, "voice", "auth.json");

/** The one given with /voice setup. Read each time, so that a deleted file counts at once. */
export function savedKey(): string | undefined {
  try {
    const { api_key: key } = JSON.parse(readFileSync(FILE, "utf8")) as { api_key?: unknown };
    return typeof key === "string" && key ? key : undefined;
  } catch (err) {
    // Not the error itself: it can quote the file.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[voice] Could not read the saved key in data/voice/auth.json");
    return undefined;
  }
}

export const bosonKey = (): string | undefined => savedKey() ?? (currentEnv().BOSON_API_KEY || undefined);

/** Undefined removes it. */
export function saveKey(key: string | undefined): void {
  if (!key) return rmSync(FILE, { force: true });
  mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  // A new file each time: an old one would keep its permissions.
  const temporary = `${FILE}.${process.pid}`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify({ api_key: key })}\n`, { mode: 0o600 });
  renameSync(temporary, FILE);
}

/** Opens a conversation with it and hangs up. Throws with a reason that can be shown. */
export async function checkKey(key: string): Promise<void> {
  // It goes into a header, where a stray character is an error that quotes it.
  if (!/^[\x21-\x7e]{1,200}$/.test(key)) throw new Error("That does not look like an API key");
  const ignore = () => {};
  const conversation = await Realtime.open(key, { instructions: "", tools: [] }, {
    onAudio: ignore, onAudioDone: ignore, onSpeechStarted: ignore, onSaid: ignore, onEnd: ignore, onToolCall: async () => ({}),
  });
  conversation.close();
}
