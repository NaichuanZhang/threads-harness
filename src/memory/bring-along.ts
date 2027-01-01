// The memory of a thread that was on its own (`threadsApart`) and now shares a context: a request
// of somebody new, say, that has become the work for a customer. What its agent wrote down goes
// into the memory of that context, because nobody would ever look at the old folder again.

import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { join, parse } from "node:path";
import { createLogger } from "../logging/logger.js";
import { CONTEXTS_MEMORY, contextMemory, type Context } from "../shared/contexts.js";
import { DATA_DIR } from "../shared/paths.js";

const log = createLogger("memory");

/** Before the agent of this thread starts, when the one from before is gone and writes no more. Never throws. */
export function bringMemoryAlong(channelId: string, context: Context | undefined): void {
  const own = `.${channelId}`;
  if (!context || context.name.endsWith(own)) return;
  try {
    const root = join(DATA_DIR, CONTEXTS_MEMORY);
    if (!existsSync(root)) return;
    for (const folder of readdirSync(root).filter((name) => name.endsWith(own))) {
      const files = moveAll(join(root, folder), join(DATA_DIR, contextMemory(context)), channelId);
      log.info("The memory of a thread went along into its context", { channelId, context: context.name, files });
    }
  } catch (err) {
    log.error("The memory of a thread could not go along into its context", err, { channelId, context: context.name });
  }
}

/** With the thread's id in each name, so that nothing is replaced and it shows where a file came from. */
function moveAll(from: string, to: string, channelId: string): number {
  mkdirSync(to, { recursive: true });
  const names = readdirSync(from);
  for (const each of names) {
    const { name, ext } = parse(each);
    let target = join(to, `${name}-${channelId}${ext}`);
    for (let n = 2; existsSync(target); n++) target = join(to, `${name}-${channelId}-${n}${ext}`);
    renameSync(join(from, each), target);
  }
  rmdirSync(from);
  return names.length;
}
