// ---------------------------------------------------------------------------
// Running somebody's program to its end, or stopping it
//
// It has a process group of its own, so that at the time limit whatever it started ends
// with it. Whoever is told that it was stopped may well start it again.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** To finish what it is writing, before it is killed. */
const GRACE_MS = 3000;
/** Something it left in the background can keep its output open. */
const AFTER_EXIT_MS = 500;
const ERROR_CHARS = 500;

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
  private length = 0;

  constructor(private readonly most: number) {}

  add(part: string): void {
    this.length += part.length;
    if (this.start.length < this.most) this.start += part.slice(0, this.most - this.start.length);
    this.end = (this.end + part).slice(-ERROR_CHARS);
  }

  /** From the start. */
  get text(): string {
    const text = whole(this.start).trim();
    return this.length > this.most ? `${text}\n… cut after ${this.most.toLocaleString("en-US")} characters` : text;
  }

  /** The start and the end: some programs say first what is wrong, and some, like Python, last. */
  get ends(): string {
    const text = this.length > this.most ? "" : this.start.trim();
    if (text && text.length <= ERROR_CHARS) return text;
    const half = Math.floor((ERROR_CHARS - 5) / 2);
    return `${whole(this.start.trimStart().slice(0, half))}\n…\n${whole((text || this.end.trimEnd()).slice(-half))}`;
  }

  get isEmpty(): boolean {
    return this.start.trim() === "";
  }
}

/** Without half of an emoji where it was cut, which Codex cannot read. */
const whole = (text: string): string => text.replace(/^[\uDC00-\uDFFF]/, "").replace(/[\uD800-\uDBFF]$/, "");

/** What each gets when the bot ends. */
const running = new Map<number, NodeJS.Signals>();
function signal(group: number, name: NodeJS.Signals): void {
  try {
    process.kill(-group, name);
  } catch {
    // all of it has ended
  }
}
process.on("exit", () => running.forEach((name, group) => signal(group, name)));

/** `input` goes to its stdin. Never throws. */
export function runProgram([program = "", ...args]: readonly string[], env: Record<string, string>, input: string, { timeoutMs, outputChars, cwd }: ProgramLimits): Promise<ProgramResult> {
  let child: ChildProcess;
  try {
    child = spawn(program, args, { env, cwd, detached: true });
  } catch (err) {
    return Promise.resolve({ ok: false, text: cannotStart(program, cwd, err as NodeJS.ErrnoException) });
  }
  const group = child.pid;
  if (group) running.set(group, "SIGTERM");
  const out = new Output(outputChars), problems = new Output(ERROR_CHARS);
  child.stdout?.setEncoding("utf8").on("data", (part: string) => out.add(part));
  child.stderr?.setEncoding("utf8").on("data", (part: string) => problems.add(part));
  // A program that never reads its input closes the pipe; that is not a failure.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  const detail = () => (problems.isEmpty ? (out.isEmpty ? "" : out.ends) : problems.ends);
  return new Promise((resolve) => {
    const limit = setTimeout(() => {
      done({ ok: false, text: [`It took longer than ${timeoutMs / 1000} seconds and was stopped.`, detail()].filter(Boolean).join(" ") });
      if (!group) return;
      signal(group, "SIGTERM");
      running.set(group, "SIGKILL");
      setTimeout(() => {
        signal(group, "SIGKILL");
        running.delete(group);
      }, GRACE_MS).unref();
    }, timeoutMs);
    const done = (result: ProgramResult) => {
      clearTimeout(limit);
      resolve(result);
    };
    const ended = (code: number | null, by: NodeJS.Signals | null) =>
      done(code === 0 ? { ok: true, text: out.text } : { ok: false, text: detail() || (by ? `It was ended by ${by}` : `It failed without a word, with exit code ${code}`) });

    child.on("error", (err) => done({ ok: false, text: cannotStart(program, cwd, err) }));
    child.on("exit", (code, by) => {
      if (group && running.get(group) === "SIGTERM") running.delete(group);
      setTimeout(() => {
        ended(code, by);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, AFTER_EXIT_MS).unref();
    });
    child.on("close", ended);
  });
}

function cannotStart(program: string, cwd: string | undefined, { code, message }: NodeJS.ErrnoException): string {
  if (cwd && !existsSync(cwd)) return `Its folder is gone: ${path.basename(cwd)}`;
  const isThere = program.includes("/") && existsSync(path.resolve(cwd ?? "", program));
  if (code === "ENOENT") return isThere ? `${program} cannot start: the program in its first line is not on this machine, or the line ends as on Windows` : `There is no program ${program}`;
  if (code === "EACCES") return `${program} may not be run. chmod +x ${program} allows it`;
  if (code === "ENOEXEC") return `${program} cannot start: its first line has to say what runs it, for example #!/bin/sh`;
  return `${program} cannot start: ${message}`;
}
