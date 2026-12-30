// The bot's own tools for an agent with a profile: they reach the place it is in, the files
// in its folder and the skills it was given, whatever the model asks for.

import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInsideDir } from "./session-dirs.js";

export interface Within {
  /** Its own folder. */
  dir: string;
  skills: readonly string[];
}

type Handler = (input: any, extra: unknown) => Promise<any>;

const refused = (reason: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error: reason }) }], isError: true });

/**
 * A copy of a file in its folder. The agent can have programs running that put a link in
 * its place at any moment, so what is copied is the file that was open while the path was
 * checked. A second name of a file can be one of a file outside.
 */
export function copyOfOwn(file: string, dir: string): { copy: string; cleanUp: () => void } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path.resolve(dir, file), constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    const real = realpathSync.native(path.resolve(dir, file));
    const there = statSync(real);
    const isSame = there.dev === opened.dev && there.ino === opened.ino;
    if (!opened.isFile() || opened.nlink > 1 || !isSame || !isInsideDir(realpathSync.native(dir), real)) return undefined;
    const temp = mkdtempSync(path.join(tmpdir(), "th-send-"));
    const copy = path.join(temp, path.basename(real));
    writeFileSync(copy, readFileSync(fd));
    return { copy, cleanUp: () => rmSync(temp, { recursive: true, force: true }) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The same tools, for this place only. */
export function keepWithin<T extends { name: string; handler: Handler }>(tools: T[], channelId: string, { dir, skills }: Within): T[] {
  return tools.map((one) => ({
    ...one,
    handler: async (input: Record<string, unknown>, extra: unknown) => {
      if (input.channel_id !== undefined && input.channel_id !== channelId) return refused("You can only use this in the conversation you are in.");
      if (input.scope !== undefined && input.scope !== "current") return refused("You can only use this in the conversation you are in.");
      if (input.skill_name !== undefined && !skills.includes(String(input.skill_name))) return refused("You do not have this skill.");
      if (input.file_path === undefined) return one.handler(input, extra);
      const file = copyOfOwn(String(input.file_path), dir);
      if (!file) return refused("You can only send files that are in your own folder.");
      try {
        return await one.handler({ ...input, file_path: file.copy }, extra);
      } finally {
        file.cleanUp();
      }
    },
  }));
}
