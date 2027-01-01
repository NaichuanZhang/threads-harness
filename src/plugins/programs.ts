// How the programs of a plugin are started.

import path from "node:path";
import { toolEnv } from "../shared/command-tool.js";
import { DATA_DIR } from "../shared/paths.js";

/** `node` is the one the bot runs with, whatever is first in PATH. */
export const programOf = ([program = "", ...args]: readonly string[]): string[] => [program === "node" ? process.execPath : program, ...args];

/** Where the interface for apps listens (control/server.ts), for programs that stay on and talk to the bot. */
export const SOCKET = { TH_SOCKET: path.join(DATA_DIR, "control.sock") };

/** What a server and a service find: no more than a tool, and where the bot listens. */
export const stayingEnv = (facts: Record<string, string>): Record<string, string> => toolEnv({ ...facts, ...SOCKET });
