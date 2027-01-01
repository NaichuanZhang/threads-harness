// ---------------------------------------------------------------------------
// Programs of plugins that stay on
//
// The bot starts them when it is connected and its socket is open, and ends them when it ends,
// when their plugin is switched off, or when what they are started with has changed. One that
// ends by itself is started again, after a pause that grows.
//
// They stay in the bot's process group, so the watchdog takes them along with a bot that hangs.
// One that was left behind all the same, by a bot that was killed without it, is ended before the
// next one starts: two of them would do everything twice.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { startOf } from "../shared/process-start.js";
import { stopTree } from "../shared/run-program.js";
import { programOf, stayingEnv } from "./programs.js";
import { envOf, findPlugins } from "./service.js";
import { dataDirOf, folderOf, readKeys, type PluginId } from "./store.js";

const log = createLogger("plugins");

/** How often is looked whether something has to start, end or start again. */
const LOOK_MS = 5_000;
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/** One that ran for this long was fine, and begins again with a short pause. */
const SETTLED_MS = 60_000;
/** Ended again and again for this long: the operator hears of it. */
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
  pauseMs: number;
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

function wantedNow(): Wanted[] {
  return findPlugins().flatMap(({ id, entry, plugin, problem }) => {
    if (!plugin || problem || !entry.on) return [];
    const env = stayingEnv(envOf(plugin, dataDirOf(id), entry.settings, readKeys(id)));
    return Object.entries(plugin.services).map(([name, { command }]) => ({
      key: `${id} ${name}`, id, plugin: plugin.name, name, command, cwd: plugin.dir, env,
      version: JSON.stringify([command, plugin.dir, plugin.version, env, timeOf(path.join(plugin.dir, "plugin.json"))]),
    }));
  });
}

const folder = (id: PluginId): string => path.join(folderOf(id), "services");
/** What a service prints, for whoever wants to know why it ended. */
export const logFile = (id: PluginId, name: string): string => path.join(folder(id), `${name}.log`);
const pidFile = ({ id, name }: Wanted): string => path.join(folder(id), `${name}.pid`);

export class ServiceKeeper {
  private readonly kept = new Map<string, Kept>();
  private timer: NodeJS.Timeout | undefined;
  private looking: Promise<void> = Promise.resolve();
  private isStopped = false;

  constructor(private readonly tell: (text: string) => Promise<boolean>) {}

  start(): void {
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    void this.look();
  }

  /** Resolves when all have ended. */
  async stop(): Promise<void> {
    this.isStopped = true;
    clearInterval(this.timer);
    await this.looking;
    await Promise.all([...this.kept.values()].map((one) => this.end(one)));
    this.kept.clear();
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
    this.looking = this.looking.then(() => this.compare()).catch((err: unknown) => log.error("Could not look after the programs of plugins", err));
    return this.looking;
  }

  private async compare(): Promise<void> {
    if (this.isStopped) return;
    const wanted = new Map(wantedNow().map((one) => [one.key, one]));
    for (const [key, one] of this.kept) {
      const now = wanted.get(key);
      if (now?.version === one.wanted.version) continue;
      await this.end(one);
      this.kept.delete(key);
    }
    for (const [key, one] of wanted) if (!this.kept.has(key)) this.kept.set(key, { wanted: one, startedAt: 0, nextAt: 0, pauseMs: FIRST_PAUSE_MS, lastWords: "" });
    for (const one of this.kept.values()) if (!one.child && Date.now() >= one.nextAt) await this.begin(one);
  }

  private async begin(one: Kept): Promise<void> {
    const { wanted } = one;
    await endLeftBehind(wanted);
    if (this.isStopped) return;
    const output = openLog(wanted);
    const [program = "", ...args] = programOf(wanted.command);
    const child = spawn(program, args, { cwd: wanted.cwd, env: wanted.env, stdio: ["ignore", "pipe", "pipe"] });
    one.child = child;
    one.startedAt = Date.now();
    one.lastWords = "";
    const hear = (part: string) => {
      one.lastWords = (one.lastWords + part).slice(-LAST_WORDS);
      output.write(part);
    };
    child.stdout.setEncoding("utf8").on("data", hear);
    child.stderr.setEncoding("utf8").on("data", hear);
    child.once("error", (err) => this.ended(one, child, err.message));
    child.once("exit", (code, signal) => this.ended(one, child, one.lastWords.trim() || (signal ? `ended by ${signal}` : `ended with exit code ${code}`)));
    child.once("close", () => output.end());
    if (child.pid !== undefined) writeFileSync(pidFile(wanted), JSON.stringify({ pid: child.pid, start: startOf(child.pid) }), { mode: 0o600 });
    log.info("A program of a plugin was started", { plugin: wanted.plugin, service: wanted.name });
  }

  private ended(one: Kept, child: ChildProcess, why: string): void {
    if (one.child !== child) return;
    one.child = undefined;
    rmSync(pidFile(one.wanted), { force: true });
    if (one.isEnding || isRestarting()) return;
    const now = Date.now();
    const wasFine = now - one.startedAt >= SETTLED_MS;
    one.pauseMs = wasFine ? FIRST_PAUSE_MS : Math.min(one.pauseMs * 2, LONGEST_PAUSE_MS);
    one.nextAt = now + one.pauseMs;
    one.failingSince = wasFine ? now : one.failingSince ?? now;
    one.isTold &&= !wasFine;
    one.lastWords = why;
    const { plugin, name } = one.wanted;
    log.warn("A program of a plugin ended by itself. It is started again", { plugin, service: name, why, inMs: one.pauseMs });
    if (one.isTold || now - one.failingSince < TELL_AFTER_MS) return;
    one.isTold = true;
    void this.tell(`⚠️ The program \`${name}\` of the plugin **${plugin}** does not stay on. I keep trying. It said last:\n\`\`\`\n${why.replaceAll("`", "'")}\n\`\`\``);
  }

  private async end(one: Kept): Promise<void> {
    const { child, wanted } = one;
    one.isEnding = true;
    if (!child?.pid) return;
    await stopTree(child.pid);
    rmSync(pidFile(wanted), { force: true });
    log.info("A program of a plugin was ended", { plugin: wanted.plugin, service: wanted.name });
  }
}

/** The one before this is too large is kept beside it. */
function openLog({ id, name }: Wanted) {
  const file = logFile(id, name);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MOST_LOG) renameSync(file, `${file}.1`);
  const stream = createWriteStream(file, { flags: "a", mode: 0o600 });
  stream.on("error", (err) => log.warn("Cannot write what a program of a plugin says", { file: path.basename(file), error: String(err) }));
  return stream;
}

/** A process id is used again after a while, so its start has to be the same too. */
async function endLeftBehind(wanted: Wanted): Promise<void> {
  const file = pidFile(wanted);
  if (!existsSync(file)) return;
  try {
    const { pid, start } = JSON.parse(readFileSync(file, "utf8")) as { pid: number; start: string | null };
    if (start && startOf(pid) === start) {
      log.warn("A program of a plugin was left behind by the bot before this one. It is ended first", { plugin: wanted.plugin, service: wanted.name });
      await stopTree(pid);
    }
  } catch (err) {
    log.warn("Cannot tell whether a program of a plugin was left behind", { plugin: wanted.plugin, service: wanted.name, error: String(err) });
  }
  rmSync(file, { force: true });
}
