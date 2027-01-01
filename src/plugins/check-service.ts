// ---------------------------------------------------------------------------
// Runs the checks of plugins, and hands what is open to the wake service
//
// One timer serves all. A check runs only while its plugin is on, works, and has a
// channel where it wakes agents. A result counts only for the settings it was asked
// with. That the last one failed is kept in the database, so that a restart does not
// begin to count again.
// ---------------------------------------------------------------------------

import { deleteConfig, getChannelConfig, getConfig, setConfig } from "../db/index.js";
import { FRESH_MS, listKeyOf, pluginKeyOf, type CheckResult } from "../interface/check-list.js";
import type { OpenList } from "../interface/open-list.js";
import { allLists, getList } from "../interface/store.js";
import { tellOperator } from "../interface/tell-operator.js";
import type { PluginChecks, WakeService } from "../interface/wake-service.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { plannedAgent } from "../sdk/destination.js";
import { answersIn, guestThreadFor } from "../shared/access.js";
import type { Whereabouts } from "../shared/apps.js";
import { profileAt } from "../shared/config.js";
import { getModelServer } from "../shared/local-model.js";
import { runCheck } from "./check.js";
import { everyMs } from "./manifest.js";
import { envOf, findPlugins, nameOf, originOf, rivalIn, usedAt, type Found } from "./service.js";
import { change, dataDirOf, isFromGitHub, keyOf, readKeys, type PluginId } from "./store.js";
import { clearOldFiles } from "./versions.js";

const log = createLogger("plugins");

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** After a start the bot has enough to do. Then one after the other. */
const FIRST_RUN_MS = 5_000;
const BETWEEN_FIRST_MS = 2_000;
/** Each can take a minute, and be a program that needs memory. */
const AT_ONCE = 4;
const AFTER_FAILURE_MS = 10 * MINUTE;
/** So often and for so long, and it is no hiccup. */
const TELL_AFTER = 3;
const TELL_AFTER_MS = 2 * HOUR;
/** Somebody can have changed a plugin's folder, or state.json by hand. */
const LOOK_AGAIN_MS = 5 * MINUTE;
/** The folders are read for each question about a plugin, and a busy moment has many. */
const REMEMBER_MS = 1_000;

/** What is known about the check of a plugin. In the database. */
interface Past {
  lastRunAt: number;
  /** Of the failures since the last good run. */
  failures: number;
  failingSince?: number;
  problem?: string;
  told?: true;
}

export interface CheckStatus extends Partial<Past> {
  list: OpenList | undefined;
  /** Why nobody is woken although a channel is chosen. */
  whyNot: string | undefined;
}

export type Begin = "all" | "new";

export class CheckService implements PluginChecks {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isStarted = false;
  private readonly due = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();
  private remembered: { at: number; found: Found[] } | undefined;
  private isBroken = false;

  constructor(private readonly client: any, private readonly wakes: WakeService) {}

  start(): void {
    this.isStarted = true;
    try {
      const all = findPlugins();
      all.filter(({ id }) => isFromGitHub(id)).forEach(tidy);
      const keys = new Set(all.map(({ id }) => keyOf(id)));
      for (const key of allLists().map(({ app }) => pluginKeyOf(app))) if (key !== undefined && !keys.has(key)) this.wakes.forget(key);
    } catch (err) {
      log.error("No check runs", err);
    }
    this.wanted().forEach(({ id }, index) => this.due.set(keyOf(id), Date.now() + FIRST_RUN_MS + index * BETWEEN_FIRST_MS));
    this.plan();
  }

  stop(): void {
    this.isStarted = false;
    clearTimeout(this.timer);
  }

  // --- From the operator -------------------------------------------------------

  /** Something about it was changed: look at once. */
  changed(id: PluginId): void {
    this.remembered = undefined;
    this.due.set(keyOf(id), Date.now());
    this.plan();
  }

  /** Another version is in use: how the check of the one before did says nothing about it. */
  updated(id: PluginId): void {
    deleteConfig(rowOf(keyOf(id)));
    this.changed(id);
  }

  removed(id: PluginId): void {
    this.remembered = undefined;
    this.due.delete(keyOf(id));
    deleteConfig(rowOf(keyOf(id)));
    this.wakes.forget(keyOf(id));
  }

  /** Run it to see what it says. Nobody is woken. Throws with why it failed. */
  async tryOut(one: Found): Promise<CheckResult> {
    if (!one.plugin) throw new Error(one.problem);
    return runCheck(one.plugin, envFor(one));
  }

  /** Wake an agent in this channel from now on. Throws, and changes nothing, when the check fails. */
  async begin(id: PluginId, channelId: string, which: Begin): Promise<OpenList> {
    this.remembered = undefined;
    const before = this.find(keyOf(id));
    if (!before?.plugin) throw new Error("This plugin is not there any more");
    const result = await this.tryOut(before);
    if (this.isOther(before)) throw new Error("Something about it was changed meanwhile. Try again");
    this.keep(keyOf(id), { lastRunAt: Date.now(), failures: 0 });
    // As it is by now: somebody can have changed where it is on.
    const { places } = this.find(keyOf(id))!.entry;
    const isOnThere = usedAt(this.all(), { channelId }).some((one) => one.id === id);
    const rival = isOnThere ? undefined : rivalIn(this.all(), id, channelId);
    if (rival) throw new Error(`Not in this channel: the ${originOf(rival)} plugin ${before.plugin.name} is used there`);
    change(id, { wakesIn: channelId, ...(isOnThere ? {} : { places: [...places, channelId] }) });
    this.remembered = undefined;
    this.due.set(keyOf(id), Date.now() + everyMs(before.plugin));
    this.plan();
    return this.wakes.checked({ key: keyOf(id), title: before.plugin.name, channelId }, result, which);
  }

  status(id: PluginId): CheckStatus {
    return { ...this.past(keyOf(id)), list: getList(listKeyOf(keyOf(id))), whyNot: this.whyNot(keyOf(id)) };
  }

  // --- For the wake service ----------------------------------------------------

  isActive(key: string): boolean {
    return this.active().some(({ id }) => keyOf(id) === key);
  }

  isWanted(key: string): boolean {
    return this.wanted().some(({ id }) => keyOf(id) === key);
  }

  isAny(): boolean {
    return this.active().length > 0;
  }

  whyNot(key: string): string | undefined {
    const one = this.find(key);
    const channelId = one?.entry.wakesIn;
    if (!one || !channelId) return "no channel is chosen";
    if (one.problem) return one.problem;
    return this.whyNotIn(channelId) ?? (usedAt(this.all(), { channelId }).some(({ id }) => id === one.id) ? undefined : "the plugin is not on in that channel");
  }

  lookAgain(key: string, now: number): number {
    if (this.running.has(key)) return now + FRESH_MS / 6;
    const due = this.due.get(key) ?? 0;
    // A service that is down is not asked more often because somebody waits for it.
    if ((this.past(key)?.failures ?? 0) > 0 && due > now) return due + 1_000;
    this.due.set(key, now);
    this.plan();
    return now + FRESH_MS / 6;
  }

  /** Why no agent can be woken in this channel, in words for the operator. */
  whyNotIn(channelId: string): string | undefined {
    return this.whyNotInThread({ id: channelId, guildId: this.client.channels.cache.get(channelId)?.guildId });
  }

  whyNotInThread({ id, parentId, guildId }: Whereabouts): string | undefined {
    if (profileAt(id, parentId)) return "the agent there has a profile, and so no plugins";
    if (guestThreadFor(id) || guestThreadFor(parentId)) return "guests read along there";
    const answers = answersIn({ id, parentId, guildId });
    if (answers) return answers.rule === "never" ? "I am to answer nobody there" : "I only answer mentions there";
    if (getChannelConfig(parentId ?? id)?.enabled === false) return "I am switched off in that channel";
    const { server } = plannedAgent(id, parentId);
    return server !== undefined && isLean(server) ? "the model there is too small for plugins" : undefined;
  }

  // --- The clock ---------------------------------------------------------------

  private all(): Found[] {
    const now = Date.now();
    if (this.remembered && now - this.remembered.at < REMEMBER_MS && now >= this.remembered.at) return this.remembered.found;
    let found: Found[] = [];
    try {
      found = findPlugins();
      this.isBroken = false;
    } catch (err) {
      if (!this.isBroken) this.saysBroken(err);
      this.isBroken = true;
    }
    this.remembered = { at: now, found };
    return found;
  }

  /** Nobody can say which plugins are on. Whoever relies on a check has to hear of it. */
  private saysBroken(err: unknown): void {
    log.error("No check runs", err);
    if (this.due.size > 0) void tellOperator(this.client, `⚠️ No check of a plugin runs any more: ${(err as Error).message}.`);
  }

  private find = (key: string): Found | undefined => this.all().find(({ id }) => keyOf(id) === key);
  private wanted = (): Found[] => this.all().filter(({ entry, plugin }) => entry.on && entry.wakesIn && (!plugin || plugin.check));
  private active = (): Found[] => this.wanted().filter(({ plugin, problem }) => plugin && !problem);

  private plan(): void {
    clearTimeout(this.timer);
    if (!this.isStarted) return;
    const now = Date.now();
    // Whoever ends plans again. And while nobody knows which plugins are on, what is due stays due.
    const next = this.running.size >= AT_ONCE || this.isBroken ? Infinity : Math.min(...[...this.due].flatMap(([key, at]) => (this.running.has(key) ? [] : [at])));
    this.timer = setTimeout(this.tick, Math.min(Math.max(next - now, 0), LOOK_AGAIN_MS));
    this.timer.unref?.();
  }

  private readonly tick = (): void => {
    if (isRestarting()) return;
    const now = Date.now();
    const wanted = this.wanted();
    const keys = new Set(wanted.map(({ id }) => keyOf(id)));
    for (const key of this.due.keys()) if (!keys.has(key) && !this.isBroken) this.due.delete(key);
    for (const one of wanted) {
      const key = keyOf(one.id);
      if (this.running.size >= AT_ONCE) break;
      const due = this.due.get(key) ?? 0;
      // Further away than it can be: the clock was put back.
      if (this.running.has(key) || (due > now && due <= now + Math.max(everyMs(one.plugin), AFTER_FAILURE_MS))) continue;
      this.due.set(key, now + everyMs(one.plugin));
      this.running.set(key, this.run(one).finally(() => {
        this.running.delete(key);
        this.plan();
      }));
    }
    this.plan();
  };

  /** Never throws. */
  private async run(one: Found): Promise<void> {
    const key = keyOf(one.id);
    try {
      let result: CheckResult | undefined, problem = "";
      try {
        // One that cannot be used is a check that fails: whoever relies on it would hear nothing.
        if (one.problem) throw new Error(one.problem);
        result = await this.tryOut(one);
      } catch (err) {
        problem = (err as Error).message;
      }
      // It was asked something else, or was not to be asked at all.
      if (this.isOther(one)) return void this.due.set(key, Date.now());
      if (!result) return await this.failed(one, problem);
      if (this.past(key)?.failures) log.info(`The check of ${one.plugin!.name} works again`);
      this.keep(key, { lastRunAt: Date.now(), failures: 0 });
      this.wakes.checked({ key, title: one.plugin!.name, channelId: one.entry.wakesIn! }, result);
    } catch (err) {
      log.error(`The check of ${nameOf(one)} could not be kept`, err);
    }
  }

  private async failed(one: Found, problem: string): Promise<void> {
    const key = keyOf(one.id), name = nameOf(one), now = Date.now(), before = this.past(key);
    const past: Past = { lastRunAt: now, failures: (before?.failures ?? 0) + 1, failingSince: before?.failingSince ?? now, problem, ...(before?.told ? { told: true } : {}) };
    this.due.set(key, now + Math.min(everyMs(one.plugin), AFTER_FAILURE_MS));
    const isTime = past.failures >= TELL_AFTER && now - past.failingSince! >= TELL_AFTER_MS && !past.told;
    this.keep(key, isTime ? { ...past, told: true } : past);
    if (past.failures === 1) log.warn(`The check of ${name} failed: ${problem}`);
    if (isTime) {
      log.error(`The check of ${name} has failed since ${new Date(past.failingSince!).toISOString()}`, undefined, { problem });
      await tellOperator(this.client, `⚠️ The check of **${name}** has failed since <t:${Math.floor(past.failingSince! / 1000)}:t>, so it wakes nobody. \`/plugins show name:${name}\` has the settings. It said:\n${asQuote(problem)}`);
    }
  }

  /** Are its settings, its channel or its folder other ones by now? */
  private isOther(one: Found): boolean {
    this.remembered = undefined;
    const now = this.find(keyOf(one.id));
    return !now || printOf(now) !== printOf(one);
  }

  private past(key: string): Past | undefined {
    const row = getConfig(rowOf(key));
    return row === undefined ? undefined : (JSON.parse(row) as Past);
  }

  private keep(key: string, past: Past): void {
    setConfig(rowOf(key), JSON.stringify(past));
  }
}

/** Versions that agents had before the bot was started again. What cannot be deleted harms nobody. */
function tidy({ id }: Found): void {
  try {
    clearOldFiles(id);
  } catch (err) {
    log.warn(`Old files of ${id} are still there: ${(err as Error).message}`);
  }
}

const rowOf = (key: string): string => `plugin_check:${key}`;
const envFor = ({ id, entry, plugin }: Found): Record<string, string> => envOf(plugin!, dataDirOf(id), entry.settings, readKeys(id));
const printOf = ({ id, dir, entry: { on, wakesIn, settings } }: Found): string => JSON.stringify([dir, on, wakesIn, settings, readKeys(id)]);
const asQuote = (text: string): string => `\`\`\`\n${text.replace(/`/g, "ˋ").slice(0, 500)}\n\`\`\``;

function isLean(server: string): boolean {
  try {
    return getModelServer(server).lean;
  } catch {
    return false; // it cannot be used, and the session says so
  }
}
