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
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

type Env = NodeJS.ProcessEnv;

const readEnvFile = (path: string): Env => (existsSync(path) ? parse(readFileSync(path)) : {});

/** Call it once, at the start. What it returns gives the environment for a bot started now. */
export function botEnvReader(path: string, env: Env = process.env): () => Env {
  const atStart = readEnvFile(path);
  const setElsewhere = Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== atStart[name]));
  return () => ({ ...readEnvFile(path), ...setElsewhere });
}
