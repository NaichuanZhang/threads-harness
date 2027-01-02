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
import { allPlaced, change, dataDirOf, EVERYWHERE, isFromGitHub, isLocal, readKeys, sourceOf, type Entry, type Placed, type PluginId, type Value } from "./store.js";
import { filesDir, readVersions, type Versions } from "./versions.js";

const log = createLogger("plugins");

export interface Found {
  id: PluginId;
  /** With its plugin.json. */
  dir: string;
  entry: Entry;
  /** Of one from GitHub. Missing when nobody can read which there are. */
  versions?: Versions;
  /** Missing when its folder cannot be used, see `problem`. */
  plugin?: Plugin;
  /** Why it does nothing although it is on, in words for the operator. */
  problem?: string;
  /** Places of its where another plugin of the same name is used. */
  yields?: string[];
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
  return allPlaced().map(look).reduce<Found[]>((before, one) => {
    if (!isUsed(one)) return [...before, one];
    const rivals = before.filter((other) => isUsed(other) && other.plugin?.name === one.plugin?.name);
    const ownerOf = (place: string) => rivals.find(({ entry, yields }) => entry.places.includes(place) && !yields?.includes(place));
    const yields = one.entry.places.filter(ownerOf);
    if (yields.length === 0) return [...before, one];
    const isLeftOut = yields.length === one.entry.places.length;
    return [...before, { ...one, yields, ...(isLeftOut ? { problem: `the ${originOf(ownerOf(yields[0]!)!)} plugin ${one.plugin!.name} is on in the same place` } : {}) }];
  }, []);
}

/** At the start, for those that were added before names were kept. Never throws. */
export function rememberNames(): void {
  try {
    for (const { id, plugin, entry } of findPlugins()) if (isLocal(id) && plugin && entry.name !== plugin.name) change(id, { name: plugin.name });
  } catch (err) {
    log.warn(`Could not note the names of plugins: ${(err as Error).message}`);
  }
}

const isUsed = ({ entry, problem }: Found): boolean => entry.on && !problem;

function look({ id, dir, entry }: Placed): Found {
  if (!isFromGitHub(id)) return lookIn({ id, dir, entry });
  try {
    const versions = readVersions(id);
    if (!versions) throw new Error("its files are gone. Add it again");
    return lookIn({ id, dir: filesDir(id, versions.used), entry, versions });
  } catch (err) {
    return { id, dir, entry, problem: (err as Error).message };
  }
}

function lookIn(one: Found): Found {
  let plugin: Plugin | undefined;
  try {
    plugin = readPlugin(one.dir);
    const problem = problemOf(one.id, plugin, one.entry);
    return { ...one, plugin, ...(problem ? { problem } : {}) };
  } catch (err) {
    return { ...one, ...(plugin ? { plugin } : {}), problem: (err as Error).message };
  }
}

/** Also of one that cannot be read. */
export const nameOf = ({ dir, plugin, versions }: Found): string => plugin?.name ?? versions?.used.name ?? path.basename(dir);

/** Whose it is, for people. A repository can have another name and owner by now than in the id. */
export const originOf = ({ id, versions }: Found): string => (versions ? [versions.used.repository, versions.folder].filter(Boolean).join("/") : sourceOf(id));

export const covers = ({ places }: Entry, { channelId, parentId }: Place): boolean => [EVERYWHERE, channelId, parentId].some((one) => one && places.includes(one));

/**
 * The ones that are on here and work. The others are in /logs and in `/plugins list`. Of two
 * with one name it is the one that is set closest: for the thread, its channel, or everywhere.
 */
export function pluginsAt(place: Place): Ready[] {
  let all: Found[];
  try {
    all = findPlugins();
  } catch (err) {
    log.error("No plugin is used", err, { channelId: place.channelId });
    return [];
  }
  for (const { id, entry, problem } of all) if (problem && entry.on && covers(entry, place)) log.warn(`The plugin ${id} is on but not used: ${problem}`, { channelId: place.channelId });
  return usedAt(all, place).map(({ id, entry, plugin }) => ({ id, plugin, env: envOf(plugin, dataDirOf(id), entry.settings, readKeys(id)) }));
}

/** Another one of its name that has this channel, and comes first. */
export function rivalIn(all: readonly Found[], id: PluginId, channelId: string): Found | undefined {
  const mine = all.findIndex((one) => one.id === id);
  return all.slice(0, mine).find((one) => isUsed(one) && one.plugin?.name === all[mine]?.plugin?.name && one.entry.places.includes(channelId));
}

/** Of these, the ones that agents have in this place. */
export function usedAt(all: readonly Found[], { channelId, parentId }: Place): (Found & { plugin: Plugin })[] {
  const closest = [channelId, parentId, EVERYWHERE].flatMap((where) => all.filter((one) => isUsed(one) && where && one.entry.places.includes(where) && !one.yields?.includes(where)));
  return closest.reduce<(Found & { plugin: Plugin })[]>((used, one) => {
    const { plugin } = one;
    return !plugin || used.some((other) => other.plugin.name === plugin.name) ? used : [...used, { ...one, plugin }];
  }, []);
}

/** As agents see it, so that two plugins can have a skill of the same name. */
export const skillName = (plugin: Plugin, skill: PluginSkill): string => `${plugin.name}:${skill.name}`;

/** A skill of one of these. Its files can be links to others of the plugin. */
export function pluginSkill(name: string, plugins: readonly Plugin[]): { dir: string; within: string } | undefined {
  const [pluginName, own] = name.split(":");
  if (own === undefined) return undefined;
  const plugin = plugins.find((one) => one.name === pluginName);
  const skill = plugin?.skills.find((one) => one.name === own);
  return plugin && skill && { dir: skill.dir, within: plugin.dir };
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

/** By the folder: each version from GitHub has its own, and an agent can still run the one before. */
const lastRuns = new Map<string, { last: LastRun; failed?: LastRun }>();

export function noteRun(dir: string, run: LastRun): void {
  lastRuns.set(dir, { last: run, failed: run.ok ? lastRuns.get(dir)?.failed : run });
}

export const forgetRuns = (dir: string): void => void lastRuns.delete(dir);

export const runsOf = (dir: string): { last?: LastRun; failed?: LastRun } => lastRuns.get(dir) ?? {};
