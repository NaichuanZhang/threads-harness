// What one agent has of the key box, and whether it has to start again to have what it may
// have by now. Starting again ends what it left running in the background, so that is only
// for what it cannot be given while it runs.

import type { AgentSession } from "../providers/types.js";
import { variablesIn } from "../shared/config-variables.js";
import { getAppConfig } from "../shared/config.js";
import { keysForAgents, keyValues } from "./box.js";

/** An agent that hangs must not hold up the others, or the person who has just entered a key. */
const LIMIT_MS = 5_000;

type Keys = Readonly<Record<string, string | undefined>>;

/** What a program of the agent finds under this name. */
const valueIn = (keys: Keys, name: string): string | undefined => (Object.hasOwn(keys, name) ? keys[name] : process.env[name]);

/** Keys in the box that `mcpServers` of the config name. Those servers read them only when they start, with the agent. */
function keysOfServers(): string {
  const all = keyValues();
  return JSON.stringify(variablesIn(getAppConfig().mcpServers).map((name) => all[name]));
}

export class HeldKeys {
  /** Made when the agent starts, which is given the same. */
  private held: Keys = keysForAgents();
  private readonly ofServers = keysOfServers();

  has = (name: string): boolean => valueIn(this.held, name) !== undefined;

  /** Names whose value is another one now. */
  private changed(now: Keys): string[] {
    return [...new Set([...Object.keys(this.held), ...Object.keys(now)])].filter((name) => valueIn(this.held, name) !== valueIn(now, name));
  }

  get isOld(): boolean {
    return this.changed(keysForAgents()).length > 0 || this.ofServers !== keysOfServers();
  }

  /** What is new, while the agent runs. Does nothing where that does not work, or with one that was taken away. Throws when the agent does not take it. */
  async giveTo({ giveKeys }: Pick<AgentSession, "giveKeys">): Promise<void> {
    const now = keysForAgents();
    const fresh = Object.fromEntries(this.changed(now).flatMap((name) => (now[name] === undefined ? [] : [[name, now[name]!] as const])));
    if (!giveKeys || Object.keys(fresh).length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const tooLate = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("it does not answer")), LIMIT_MS)));
    await Promise.race([giveKeys(fresh), tooLate]).finally(() => clearTimeout(timer));
    this.held = { ...this.held, ...fresh };
  }
}
