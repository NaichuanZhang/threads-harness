// The memory of a thread that was on its own (`threadsApart`) and now shares a context: a request
// of somebody new, say, that has become the work for a customer. What its agent wrote down goes
// into the memory of that context, because nobody would ever look at the old folder again.
//
// Each file gets the thread's id into its name. So it shows where it came from, replaces nothing,
// and can go on with the thread when that was put into the wrong context first.

import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { join, parse } from "node:path";
import { createLogger } from "../logging/logger.js";
import { CONTEXTS_MEMORY, contextMemory, type Context } from "../shared/contexts.js";
import { DATA_DIR } from "../shared/paths.js";

const log = createLogger("memory");

/**
 * Before an agent starts there, when the one from before is gone and writes no more. `threads`: the
 * one it starts in, and those it came out of that share its context. Never throws.
 */
export function bringMemoryAlong(threads: readonly string[], context: Context | undefined): void {
  const root = join(DATA_DIR, CONTEXTS_MEMORY);
  if (!context || !existsSync(root)) return;
  for (const id of threads) {
    try {
      const others = readdirSync(root, { withFileTypes: true }).filter((one) => one.isDirectory() && one.name !== context.name);
      const files = others.reduce((count, { name }) => count + moveFrom(join(root, name), join(DATA_DIR, contextMemory(context)), id), 0);
      if (files > 0) log.info("The memory of a thread went along into its context", { channelId: id, context: context.name, files });
    } catch (err) {
      log.error("The memory of a thread could not go along into its context", err, { channelId: id, context: context.name });
    }
  }
}

/** The whole folder when it was this thread's alone, and elsewhere what came from there. */
function moveFrom(folder: string, to: string, id: string): number {
  const marked = new RegExp(`-${id}(?:-\\d+)?$`);
  const isItsOwn = folder.endsWith(`.${id}`);
  const files = readdirSync(folder).filter((each) => isItsOwn || marked.test(parse(each).name));
  for (const each of files) {
    mkdirSync(to, { recursive: true });
    const { name, ext } = parse(each);
    const plain = `${name.replace(marked, "")}-${id}`;
    let target = join(to, plain + ext);
    for (let n = 2; existsSync(target); n++) target = join(to, `${plain}-${n}${ext}`);
    renameSync(join(folder, each), target);
  }
  if (isItsOwn) rmdirSync(folder);
  return files.length;
}
