// ---------------------------------------------------------------------------
// The environment the bot is started with
//
// .env is read again for every start, so /restart picks up a changed key. That
// needs to know which variables came from .env, and nothing records it: start.sh
// sources the file and systemd loads it (EnvironmentFile), both before the daemon
// runs. So this goes by value: a variable that has the value .env gives it when
// the daemon starts belongs to .env from then on. One with another value was set
// elsewhere. It wins over .env, as it always did, and is never changed.
//
// The price: a variable set to the same value in both places follows .env.
//
// If .env cannot be read later on, the last values that were read stay in use. An
// error would end the daemon, and nothing would be left to start the bot.
//
// The bot uses it as well, for the keys of model servers (shared/current-env.ts).
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

type Env = NodeJS.ProcessEnv;

const readEnvFile = (path: string): Env => (existsSync(path) ? parse(readFileSync(path)) : {});

/** Call it once, at the start. What it returns gives the environment as it is now. */
export function botEnvReader(path: string, env: Env = process.env): () => Env {
  const atStart = readEnvFile(path);
  let lastRead = atStart;
  return () => {
    try {
      lastRead = readEnvFile(path);
    } catch (err) {
      console.error(`[env] Could not read ${path}, using the values read before: ${err}`);
    }
    const setElsewhere = Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== atStart[name]));
    return { ...lastRead, ...setElsewhere };
  };
}
