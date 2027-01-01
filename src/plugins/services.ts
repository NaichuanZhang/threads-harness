// ---------------------------------------------------------------------------
// Programs of plugins that stay on
//
// The bot starts them when it is connected and its socket is open, and ends them when it ends,
// when their plugin is switched off, or when what they are started with has changed. One that
// ends by itself is started again, after a pause that grows.
//
// Each has a process group of its own. So it hears from the bot alone that it is to end, and once;
// what it started ends with it; and a script that signals its whole group does not end the bot.
// A bot that is killed leaves them behind. The next one ends them before it starts any: two of
// one kind would do everything twice.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from "node:fs";
import { uptime } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { startOf } from "../shared/process-start.js";
import { groupOf, signalAll } from "../shared/process-tree.js";
import { cannotStart, stopGroup } from "../shared/run-program.js";
import { programOf, stayingEnv } from "./programs.js";
import { envOf, findPlugins } from "./service.js";
import { dataDirOf, folderOf, PLUGINS_DIR, readKeys, type PluginId } from "./store.js";

const log = createLogger("plugins");

/** How often is looked whether something has to start, end or start again. */
const LOOK_MS = 5_000;
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/** One that ran for this long begins again with a short pause. */
const SETTLED_MS = 60_000;
/** Ended again and again for this long: the operator hears of it. And one that ran for this long was fine. */
const TELL_AFTER_MS = 10 * 60_000;
const MOST_LOG = 2 * 1024 * 1024;
const LAST_WORDS = 300;

/** What has to run. */
interface Wanted {
  key: string;
  id: PluginId;
  plugin: string;
  name: string;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  /** Changes when it has to be started again. */
  version: string;
}

interface Kept {
  wanted: Wanted;
  child?: ChildProcess;
  startedAt: number;
  /** When it has to be started next, while it is not running. */
  nextAt: number;
  /** How long it waited last, and next. */
  waitMs: number;
  pauseMs: number;
  /** What it started and left behind is being ended. */
  clearing?: Promise<void>;
  /** Since when it does not stay on. */
  failingSince?: number;
  isTold?: boolean;
  lastWords: string;
  isEnding?: boolean;
}

export interface ServiceState {
  name: string;
  /** Since when it runs. Missing while it does not. */
  since?: number;
  /** What it said last, when it ended by itself. */
  problem?: string;
}

const timeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** What has to run, and the plugins that are on and cannot be used, with the reason. */
function wantedNow(): { wanted: Wanted[]; broken: Map<PluginId, { name: string; problem: string }> } {
  const on = findPlugins().filter(({ entry }) => entry.on);
  const wanted = on.flatMap(({ id, entry, plugin, problem }) => {
    if (!plugin || problem) return [];
    const env = stayingEnv(envOf(plugin, dataDirOf(id), entry.settings, readKeys(id)));
    return Object.entries(plugin.services).map(([name, { command }]) => ({
      key: `${id} ${name}`, id, plugin: plugin.name, name, command, cwd: plugin.dir, env,
      version: JSON.stringify([command, plugin.dir, plugin.version, env, timeOf(path.join(plugin.dir, "plugin.json"))]),
    }));
  });
  // One whose plugin.json cannot be read had programs when there is a folder for them.
  const broken = on.flatMap(({ id, dir, plugin, problem }) =>
    problem && (plugin ? Object.keys(plugin.services).length > 0 : existsSync(folder(id))) ? [[id, { name: plugin?.name ?? path.basename(dir), problem }] as const] : [],
  );
  return { wanted, broken: new Map(broken) };
}

const folder = (id: PluginId): string => path.join(folderOf(id), "services");
/** What a service prints, for whoever wants to know why it ended. */
export const logFile = (id: PluginId, name: string): string => path.join(folder(id), `${name}.log`);
const pidFile = ({ id, name }: Wanted): string => path.join(folder(id), `${name}.pid`);
/** For a message in Discord. */
const quoted = (text: string): string => `\n\`\`\`\n${text.replaceAll("`", "'")}\n\`\`\``;

export class ServiceKeeper {
  private readonly kept = new Map<string, Kept>();
  /** Plugins that are on and cannot be used: since when, and whether the operator knows. */
  private readonly broken = new Map<PluginId, { since: number; isTold: boolean }>();
  private timer: NodeJS.Timeout | undefined;
  private looking: Promise<void> = Promise.resolve();
  private isStopped = false;
  /** What the bot before this one left behind has been ended. */
  private isClean = false;
  private lastProblem = "";

  constructor(private readonly tell: (text: string) => Promise<boolean>) {}

  start(): void {
    process.once("exit", this.onExit);
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    void this.look();
  }

  /** Also when the bot crashes: nobody may be there to start it again, and these would run on. */
  private readonly onExit = (): void => {
    for (const { child } of this.kept.values()) if (child?.pid) signalAll([-child.pid], "SIGTERM");
  };

  /** Resolves when all have ended. Never fails: the bot is on its way out. */
  async stop(): Promise<void> {
    this.isStopped = true;
    clearInterval(this.timer);
    await this.looking;
    const ends = await Promise.allSettled([...this.kept.values()].map((one) => this.end(one)));
    for (const end of ends) if (end.status === "rejected") log.error("Could not end a program of a plugin", end.reason);
    this.kept.clear();
    process.off("exit", this.onExit);
  }

  /** Of one plugin, for its card. */
  statesOf(id: PluginId): ServiceState[] {
    return [...this.kept.values()].filter(({ wanted }) => wanted.id === id).map(({ wanted, child, startedAt, failingSince, lastWords }) => ({
      name: wanted.name,
      ...(child ? { since: startedAt } : {}),
      ...(failingSince !== undefined && !child ? { problem: lastWords || "it ended without a word" } : {}),
    }));
  }

  /** One look after another. Also right after somebody changed a plugin. */
  look(): Promise<void> {
    this.looking = this.looking.then(() => this.compare()).then(
      () => void (this.lastProblem = ""),
      (err: unknown) => {
        // Every few seconds the same would fill the log.
        if (String(err) !== this.lastProblem) log.error("Could not look after the programs of plugins", err);
        this.lastProblem = String(err);
      },
    );
    return this.looking;
  }

  private async compare(): Promise<void> {
    if (this.isStopped) return;
    // Not before the first look: until the bot has its socket, another one may still be running.
    if (!this.isClean) await endLeftBehind();
    this.isClean = true;
    const found = wantedNow();
    const wanted = new Map(found.wanted.map((one) => [one.key, one]));
    for (const [key, one] of this.kept) {
      const now = wanted.get(key);
      if (now?.version === one.wanted.version) continue;
      await this.end(one);
      this.kept.delete(key);
    }
    this.noteBroken(found.broken);
    for (const [key, one] of wanted) if (!this.kept.has(key)) this.kept.set(key, { wanted: one, startedAt: 0, nextAt: 0, waitMs: 0, pauseMs: FIRST_PAUSE_MS, lastWords: "" });
    const now = Date.now();
    // Further away than it can be: the clock was put back.
    for (const one of this.kept.values()) if (!one.child && (now >= one.nextAt || one.nextAt - now > one.waitMs)) await this.begin(one);
  }

  /** Whoever relies on its programs would hear nothing. But somebody may be working on the plugin right now. */
  private noteBroken(now: ReadonlyMap<PluginId, { name: string; problem: string }>): void {
    for (const id of this.broken.keys()) if (!now.has(id)) this.broken.delete(id);
    for (const [id, { name, problem }] of now) {
      const known = this.broken.get(id);
      if (!known) {
        this.broken.set(id, { since: Date.now(), isTold: false });
        log.warn("A plugin is on, and its programs do not run because it cannot be used", { id, problem });
      } else if (!known.isTold && Date.now() - known.since >= TELL_AFTER_MS) {
        known.since = Date.now(); // when it does not arrive, not again with every look
        this.inform(known, `⚠️ The programs of the plugin **${name}** do not run, because it cannot be used:${quoted(problem)}`);
      }
    }
  }

  /** Once. When it does not arrive, at the next occasion again. */
  private inform(about: { isTold?: boolean }, text: string): void {
    about.isTold = true;
    void this.tell(text).then((arrived) => void (about.isTold = arrived));
  }

  private async begin(one: Kept): Promise<void> {
    const { wanted } = one;
    await one.clearing;
    if (this.isStopped) return;
    one.startedAt = Date.now();
    one.lastWords = "";
    const output = new ServiceLog(wanted);
    const [program = "", ...args] = programOf(wanted.command);
    const notStarted = (err: NodeJS.ErrnoException) => this.failed(one, cannotStart(program, wanted.cwd, err));
    let child: ChildProcess;
    try {
      child = spawn(program, args, { cwd: wanted.cwd, env: wanted.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (err) {
      // For some reasons Node throws, and for others it says so in an event.
      output.close();
      return notStarted(err as NodeJS.ErrnoException);
    }
    one.child = child;
    // First of all: without it an error ends the bot.
    child.once("error", (err) => {
      if (child.pid !== undefined || one.child !== child) return; // it runs, and a signal could not be sent
      one.child = undefined;
      notStarted(err);
    });
    output.take(child, (part) => (one.lastWords = (one.lastWords + part).slice(-LAST_WORDS)));
    child.once("exit", (code, signal) => this.ended(one, child, one.lastWords.trim() || (signal ? `ended by ${signal}` : `ended with exit code ${code}`)));
    if (child.pid === undefined) return;
    writeFileSync(pidFile(wanted), JSON.stringify({ pid: child.pid, start: startOf(child.pid) }), { mode: 0o600 });
    log.info("A program of a plugin was started", { plugin: wanted.plugin, service: wanted.name });
  }

  private ended(one: Kept, child: ChildProcess, why: string): void {
    if (one.child !== child) return;
    one.child = undefined;
    rmSync(pidFile(one.wanted), { force: true });
    // At once: while something is left in its group, nobody else gets its number.
    if (!one.isEnding) one.clearing = stopGroup(child.pid!, { isGone: true });
    if (!one.isEnding && !isRestarting()) this.failed(one, why);
  }

  private failed(one: Kept, why: string): void {
    const now = Date.now(), ranFor = now - one.startedAt;
    if (ranFor >= SETTLED_MS) one.pauseMs = FIRST_PAUSE_MS;
    if (ranFor >= TELL_AFTER_MS || one.failingSince === undefined) {
      one.failingSince = now;
      one.isTold = false;
    }
    one.waitMs = one.pauseMs;
    one.nextAt = now + one.waitMs;
    one.pauseMs = Math.min(one.pauseMs * 2, LONGEST_PAUSE_MS);
    one.lastWords = why;
    if (this.timer) setTimeout(() => void this.look(), one.waitMs).unref();
    const { plugin, name } = one.wanted;
    log.warn("A program of a plugin ended by itself. It is started again", { plugin, service: name, why, inMs: one.waitMs });
    if (!one.isTold && now - one.failingSince >= TELL_AFTER_MS) this.inform(one, `⚠️ The program \`${name}\` of the plugin **${plugin}** does not stay on. I keep trying. It said last:${quoted(why)}`);
  }

  private async end(one: Kept): Promise<void> {
    const { child, wanted } = one;
    one.isEnding = true;
    await one.clearing;
    if (!child?.pid) return;
    await stopGroup(child.pid);
    rmSync(pidFile(wanted), { force: true });
    log.info("A program of a plugin was ended", { plugin: wanted.plugin, service: wanted.name });
  }
}

/** What a program prints, in a file that does not grow without end. The one before it is kept beside it. */
class ServiceLog {
  private readonly file: string;
  private stream: WriteStream;
  private size: number;
  /** It cannot be written, for example because the disk is full. The program goes on all the same. */
  private isBroken = false;
  private sources: Readable[] = [];

  constructor({ id, name }: Wanted) {
    this.file = logFile(id, name);
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.size = statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
    this.stream = this.open();
  }

  /** One that prints faster than the disk takes has to wait. */
  take(child: ChildProcess, hear: (part: string) => void): void {
    this.sources = [child.stdout, child.stderr].filter((source) => source != null); // none when it could not be started
    for (const source of this.sources) {
      source.setEncoding("utf8").on("data", (part: string) => {
        hear(part);
        if (this.write(part)) return;
        this.sources.forEach((one) => one.pause());
        this.stream.once("drain", this.goOn);
      });
    }
    child.once("close", () => this.close());
  }

  close(): void {
    this.stream.end();
  }

  private readonly goOn = (): void => this.sources.forEach((one) => one.resume());

  private write(part: string): boolean {
    if (this.isBroken) return true;
    if (this.size > MOST_LOG) {
      this.stream.end();
      try {
        renameSync(this.file, `${this.file}.1`);
      } catch (err) {
        log.warn("Cannot put the log of a program of a plugin aside", { file: path.basename(this.file), error: String(err) });
      }
      this.size = 0;
      this.stream = this.open();
    }
    this.size += Buffer.byteLength(part);
    return this.stream.write(part);
  }

  private open(): WriteStream {
    const stream = createWriteStream(this.file, { flags: "a", mode: 0o600 });
    stream.on("error", (err) => {
      this.isBroken = true;
      this.goOn();
      log.warn("Cannot write what a program of a plugin says", { file: path.basename(this.file), error: String(err) });
    });
    return stream;
  }
}

/** All that a bot before this one started and did not end, whether or not its plugin is still on. */
async function endLeftBehind(): Promise<void> {
  for (const file of pidFiles()) {
    try {
      const { pid, start } = JSON.parse(readFileSync(file, "utf8")) as { pid: number; start: string | null };
      // A process id is used again after a while, and after a start of the machine at once. But not while anything is left
      // in the group of that number, so what it started is found also when it has ended itself. In the sandbox of start:mac
      // nobody says when a process was started.
      const now = startOf(pid);
      const isOther = start !== null && now !== null && now !== start;
      const isFromBeforeBoot = statSync(file).mtimeMs < Date.now() - uptime() * 1000;
      if (!isOther && !isFromBeforeBoot && (await groupOf(pid)).length > 0) {
        log.warn("A program of a plugin was left behind by the bot before this one. It is ended", { service: path.basename(file, ".pid") });
        await stopGroup(pid);
      }
    } catch (err) {
      log.warn("Cannot tell whether a program of a plugin was left behind", { file: path.basename(file), error: String(err) });
    }
    rmSync(file, { force: true });
  }
}

const filesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const pidFiles = (): string[] =>
  filesIn(PLUGINS_DIR).flatMap((name) => {
    const dir = path.join(PLUGINS_DIR, name, "services");
    return filesIn(dir).filter((file) => file.endsWith(".pid")).map((file) => path.join(dir, file));
  });
