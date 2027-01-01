// ---------------------------------------------------------------------------
// Running somebody's program to its end, or stopping it
//
// Whoever is told that a program was stopped may well start it again. So they are told when
// it has ended, with everything it started.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createLogger } from "../logging/logger.js";
import { groupOf, signalAll, treeOf } from "./process-tree.js";

const log = createLogger("agent");

/** To finish what it is writing, before it is killed. */
const GRACE_MS = 3000;
/** Something it left in the background can keep its output open. */
const AFTER_EXIT_MS = 500;
const ERROR_CHARS = 500;
/** One that never stops printing would keep the bot busy up to the time limit. */
const MOST_PRINTED = 10 * 1024 * 1024;

export interface ProgramLimits {
  timeoutMs: number;
  outputChars: number;
  /** Where it runs. Default: the bot's own folder. */
  cwd?: string;
}

export interface ProgramResult {
  ok: boolean;
  /** What it printed, or why it failed. */
  text: string;
}

/** As much of a text as is kept, however long it gets. */
class Output {
  private start = "";
  private end = "";
  private isCut = false;
  length = 0;

  constructor(private readonly most: number) {}

  add(part: string): void {
    this.length += part.length;
    const room = this.most - this.start.length;
    this.start += part.slice(0, room);
    this.end = (this.end + part).slice(-ERROR_CHARS);
    this.isCut ||= /\S/.test(part.slice(room));
  }

  /** From the start, and never more than was asked for. */
  get text(): string {
    if (!this.isCut) return whole(this.start).trim();
    const note = `\n… cut after ${this.most.toLocaleString("en-US")} characters`;
    return whole(this.start.trimStart().slice(0, this.most - note.length)) + note;
  }

  /** The start and the end: some programs say first what is wrong, and some, like Python, last. */
  get ends(): string {
    const text = this.start.trim();
    if (!this.isCut && text.length <= ERROR_CHARS) return text;
    const half = Math.floor((ERROR_CHARS - 5) / 2);
    return `${whole(text.slice(0, half))}\n…\n${whole((this.isCut ? this.end.trimEnd() : text).slice(-half))}`;
  }
}

/** Without half of an emoji where it was cut, which Codex cannot read. */
const whole = (text: string): string => text.replace(/^[\uDC00-\uDFFF]/, "").replace(/[\uD800-\uDBFF]$/, "");

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A program with everything it started. Resolves when all of it has ended. */
export const stopTree = async (pid: number): Promise<void> => stopAll(await treeOf(pid));

/** One that was started in a group of its own, with all that is in there. `isGone`: it has ended, and what it started may not have. */
export async function stopGroup(pid: number, { isGone = false } = {}): Promise<void> {
  const [group, tree] = [await groupOf(pid), isGone ? [] : await treeOf(pid)];
  await stopAll([...new Set([...tree, ...group])]);
  signalAll(await groupOf(pid), "SIGKILL"); // what began meanwhile
}

/** One signal each: for the second many have no handler any more, and would be cut off in the middle of saving. */
export async function stopAll(pids: readonly number[]): Promise<void> {
  signalAll(pids, "SIGTERM");
  for (const end = Date.now() + GRACE_MS; Date.now() < end; await pause(50)) {
    if (signalAll(pids, 0).length === 0) return;
  }
  const more = await Promise.all(signalAll(pids, 0).map(treeOf));
  signalAll([...new Set([...pids, ...more.flat()])], "SIGKILL");
  await pause(50);
}

/** `input` goes to its stdin. Never throws. */
export function runProgram([program = "", ...args]: readonly string[], env: Record<string, string>, input: string, { timeoutMs, outputChars, cwd }: ProgramLimits): Promise<ProgramResult> {
  const failed = (err: NodeJS.ErrnoException): ProgramResult => {
    log.warn("A tool cannot start", { program, code: err.code });
    return { ok: false, text: cannotStart(program, cwd, err) };
  };
  let child: ChildProcess;
  try {
    child = spawn(program, args, { env, cwd });
  } catch (err) {
    return Promise.resolve(failed(err as NodeJS.ErrnoException));
  }
  const out = new Output(outputChars), problems = new Output(ERROR_CHARS);
  const detail = () => problems.ends || out.ends;
  // A program that never reads its input closes the pipe; that is not a failure.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  return new Promise((resolve) => {
    let isStopping = false;
    const done = (result: ProgramResult) => {
      clearTimeout(limit);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };
    const stopFor = async (why: string) => {
      if (isStopping) return;
      isStopping = true;
      if (child.pid) await stopTree(child.pid);
      done({ ok: false, text: [`It ${why} and was stopped.`, detail()].filter(Boolean).join(" ") });
    };
    const limit = setTimeout(() => void stopFor(`took longer than ${timeoutMs / 1000} seconds`), timeoutMs);
    const ended = (code: number | null, by: NodeJS.Signals | null) => {
      if (isStopping) return;
      done(code === 0 ? { ok: true, text: out.text } : { ok: false, text: detail() || (by ? `It was ended by ${by}` : `It failed without a word, with exit code ${code}`) });
    };
    const read = (to: Output) => (part: string) => {
      to.add(part);
      if (to.length > MOST_PRINTED) void stopFor(`printed more than ${MOST_PRINTED / 1024 / 1024} MB`);
    };
    child.stdout?.setEncoding("utf8").on("data", read(out));
    child.stderr?.setEncoding("utf8").on("data", read(problems));
    child.on("error", (err) => done(failed(err)));
    child.on("exit", (code, by) => {
      clearTimeout(limit); // it is over, and only its output may still come
      setTimeout(() => ended(code, by), AFTER_EXIT_MS).unref();
    });
    child.on("close", ended);
  });
}

/** Its name and not where it is: guests may get to read this. */
export function cannotStart(program: string, cwd: string | undefined, { code, message }: NodeJS.ErrnoException): string {
  const name = path.basename(program);
  if (cwd && !existsSync(cwd)) return `Its folder is gone: ${path.basename(cwd)}`;
  const isThere = program.includes("/") && existsSync(path.resolve(cwd ?? "", program));
  if (code === "ENOENT") return isThere ? `${name} cannot start: the program in its first line is not on this machine, or the line ends as on Windows` : `There is no program ${name}`;
  if (code === "EACCES") return `${name} may not be run. chmod +x ${name} allows it`;
  if (code === "ENOEXEC") return `${name} cannot start: its first line has to say what runs it, for example #!/bin/sh`;
  return `${name} cannot start: ${message.replaceAll(program, name)}`;
}
