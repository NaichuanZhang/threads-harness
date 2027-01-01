// The memory of a thread that was on its own (`threadsApart`) and now shares a context: a request
// of somebody new, say, that has become the work for a customer. What its agent wrote down goes
// into the memory of that context, because nobody would ever look at the old folder again.
//
// Only once: from then on it belongs to everybody in there, who can have added to it.

import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { join, parse } from "node:path";
import { createLogger } from "../logging/logger.js";
import { CONTEXTS_MEMORY, contextMemory, type Context } from "../shared/contexts.js";
import { DATA_DIR } from "../shared/paths.js";

const log = createLogger("memory");

/** Before an agent starts there. `threads`: those whose agent is gone and writes no more. Never throws. */
export function bringMemoryAlong(threads: readonly string[], context: Context | undefined): void {
  const root = join(DATA_DIR, CONTEXTS_MEMORY);
  if (!context || !existsSync(root)) return;
  for (const id of threads) {
    try {
      const own = readdirSync(root, { withFileTypes: true }).filter((one) => one.isDirectory() && one.name.endsWith(`.${id}`) && one.name !== context.name);
      for (const { name } of own) {
        const files = moveAll(join(root, name), join(DATA_DIR, contextMemory(context)), id);
        log.info("The memory of a thread went along into its context", { channelId: id, context: context.name, files });
      }
    } catch (err) {
      log.error("The memory of a thread could not go along into its context", err, { channelId: id, context: context.name });
    }
  }
}

/** With the thread's id in each name, so that nothing is replaced and it shows where a file came from. */
function moveAll(from: string, to: string, id: string): number {
  mkdirSync(to, { recursive: true });
  const files = readdirSync(from);
  for (const each of files) {
    const { name, ext } = parse(each);
    const plain = name.endsWith(`-${id}`) ? name : `${name}-${id}`;
    let target = join(to, plain + ext);
    for (let n = 2; existsSync(target); n++) target = join(to, `${plain}-${n}${ext}`);
    renameSync(join(from, each), target);
  }
  rmdirSync(from);
  return files.length;
}
