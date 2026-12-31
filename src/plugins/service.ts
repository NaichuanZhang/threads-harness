// ---------------------------------------------------------------------------
// The plugins an agent gets, by the place it is in
//
// A place with a profile gets none: a profile lists what is there. Neither do lean
// sessions, whose window is too small for more tools.
// ---------------------------------------------------------------------------

import path from "node:path";
import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";
import { isExecutable, readPlugin, type Plugin, type PluginSkill } from "./manifest.js";
import { missingSettings, valueOf } from "./settings.js";
import { allPlaced, dataDirOf, EVERYWHERE, labelOf, readKeys, type Entry, type Placed, type PluginId, type Value } from "./store.js";

const log = createLogger("plugins");

export interface Found {
  id: PluginId;
  dir: string;
  entry: Entry;
  /** Missing when its folder cannot be used, see `problem`. */
  plugin?: Plugin;
  /** Why it does nothing although it is on, in words for the operator. */
  problem?: string;
}

/** One that works, with what its programs get. */
export interface Ready {
  id: PluginId;
  plugin: Plugin;
  env: Record<string, string>;
}

/** Where an agent is. */
export interface Place {
  channelId: string;
  parentId?: string | null;
}

const isInPath = (name: string): boolean => (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && isExecutable(path.join(dir, name)));

export const missingPrograms = ({ requires }: Pick<Plugin, "requires">): string[] => requires.filter((name) => name !== "node" && !isInPath(name));

const variableOf = (name: string): string => `TH_SETTING_${name.toUpperCase()}`;

/** What a program of the plugin sees besides PATH, HOME, LANG and TZ. */
export function envOf(plugin: Plugin, dataDir: string, given: Record<string, Value>, keys: Record<string, string>): Record<string, string> {
  const values = Object.entries(plugin.settings).flatMap(([name, setting]) => {
    const value = valueOf(name, setting, given, keys);
    return value === undefined ? [] : [[variableOf(name), String(value)] as const];
  });
  return { ...Object.fromEntries(values), TH_PLUGIN: plugin.name, TH_DATA: dataDir };
}

/** Why it cannot work as it is. Throws when its keys cannot be read or its folder cannot be made. */
function problemOf(id: PluginId, plugin: Plugin, entry: Entry): string | undefined {
  const { mcpServers, apps } = getAppConfig();
  if (Object.hasOwn(mcpServers, plugin.name) || Object.hasOwn(apps, plugin.name)) return `data/config.json has something of the name ${plugin.name} already`;
  const programs = missingPrograms(plugin);
  if (programs.length > 0) return `this machine does not have ${programs.join(", ")}`;
  const settings = missingSettings(plugin, entry.settings, readKeys(id));
  if (settings.length > 0) return `it needs a value for ${settings.join(", ")}`;
  if (entry.on) dataDirOf(id);
  return undefined;
}

/** All there are. One that is broken costs nobody the others. Throws when nobody can say which are on. */
export function findPlugins(): Found[] {
  const found = allPlaced().map(look);
  return found.map((one) => {
    const other = found.find((earlier) => found.indexOf(earlier) < found.indexOf(one) && collide(earlier, one));
    return other && !one.problem ? { ...one, problem: `the ${labelOf(other.id)} plugin ${one.plugin!.name} is on in the same place` } : one;
  });
}

function look({ id, dir, entry }: Placed): Found {
  let plugin: Plugin | undefined;
  try {
    plugin = readPlugin(dir);
    const problem = problemOf(id, plugin, entry);
    return { id, dir, entry, plugin, ...(problem ? { problem } : {}) };
  } catch (err) {
    return { id, dir, entry, ...(plugin ? { plugin } : {}), problem: (err as Error).message };
  }
}

/** Their tools would have the same names. A thread and its channel are not seen as one place here, see pluginsAt(). */
function collide(a: Found, b: Found): boolean {
  if (!a.entry.on || !b.entry.on || a.problem || a.plugin?.name !== b.plugin?.name) return false;
  const [mine, others] = [a.entry.places, b.entry.places];
  return mine.length > 0 && others.length > 0 && (mine.includes(EVERYWHERE) || others.includes(EVERYWHERE) || mine.some((place) => others.includes(place)));
}

const covers = ({ places }: Entry, { channelId, parentId }: Place): boolean => [EVERYWHERE, channelId, parentId].some((one) => one && places.includes(one));

/** The ones that are on here and work. The others are in /logs and in `/plugins list`. */
export function pluginsAt(place: Place): Ready[] {
  let all: Found[];
  try {
    all = findPlugins();
  } catch (err) {
    log.error("No plugin is used", err, { channelId: place.channelId });
    return [];
  }
  return all.reduce<Ready[]>((ready, { id, entry, plugin, problem }) => {
    if (!entry.on || !covers(entry, place)) return ready;
    // One in the thread and one in its channel.
    const why = problem ?? (ready.some((one) => one.plugin.name === plugin?.name) ? "another one of its name is on here" : undefined);
    if (plugin && !why) return [...ready, { id, plugin, env: envOf(plugin, dataDirOf(id), entry.settings, readKeys(id)) }];
    log.warn(`The plugin ${id} is on but not used: ${why}`, { channelId: place.channelId });
    return ready;
  }, []);
}

/** As agents see it, so that two plugins can have a skill of the same name. */
export const skillName = (plugin: Plugin, skill: PluginSkill): string => `${plugin.name}:${skill.name}`;

/** The folder of a skill of a plugin that is on in this place. */
export function skillDir(name: string, place: Place): string | undefined {
  const [pluginName, own] = name.split(":");
  if (own === undefined) return undefined;
  return pluginsAt(place).find(({ plugin }) => plugin.name === pluginName)?.plugin.skills.find((skill) => skill.name === own)?.dir;
}

// ---------------------------------------------------------------------------
// What went wrong last, for `/plugins show`. Until the next start.
// ---------------------------------------------------------------------------

export interface LastRun {
  at: number;
  tool: string;
  ok: boolean;
  /** What it said when it failed. */
  text: string;
}

const lastRuns = new Map<PluginId, { last: LastRun; failed?: LastRun }>();

export function noteRun(id: PluginId, run: LastRun): void {
  lastRuns.set(id, { last: run, failed: run.ok ? lastRuns.get(id)?.failed : run });
}

export const runsOf = (id: PluginId): { last?: LastRun; failed?: LastRun } => lastRuns.get(id) ?? {};
