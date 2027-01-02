// ---------------------------------------------------------------------------
// Which plugins there are, where they are on, and what the operator gave them
//
// Everything is in data/plugins and nothing in config.json: an older version refuses a
// config with a setting it does not know, and then answers nobody.
//
//   state.json            on or off, places, settings that are no keys, folders of local ones
//   <folder>/keys.json    its keys, mode 0600
//   <folder>/data/        its own, for whatever it keeps
//   <folder>/versions/    the files of one from GitHub, see versions.ts
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DATA_DIR, PROJECT_ROOT } from "../shared/paths.js";
import { MANIFEST } from "./manifest.js";

export const PLUGINS_DIR = path.join(DATA_DIR, "plugins");
/** Those that come with the bot, off until somebody switches one on. */
export const OFFICIAL_DIR = path.join(PROJECT_ROOT, "plugins");
const STATE = path.join(PLUGINS_DIR, "state.json");

/** In all channels, threads and DMs without a profile. */
export const EVERYWHERE = "everywhere";

const value = z.union([z.string(), z.number(), z.boolean()]);
export type Value = z.infer<typeof value>;

const entry = z.object({
  on: z.boolean().default(false),
  /** Ids of channels, threads and DMs, or `everywhere`. A channel covers its threads. */
  places: z.array(z.string()).default([]),
  /** The channel where its check wakes agents. Nobody is woken without one. */
  wakesIn: z.string().optional(),
  settings: z.record(z.string(), value).default({}),
  /** Where a local one is. Read in place, so its author sees every change at once. */
  dir: z.string().optional(),
  /** Of a local one, as it was last read: when it is in another folder one day, this says that it is the same. */
  name: z.string().optional(),
});
export type Entry = z.infer<typeof entry>;

const state = z.record(z.string(), entry);
type State = z.infer<typeof state>;

/**
 * `official:<name>`, `local:<path of the folder>` or `github:<owner>/<repository>[/<folder>]`.
 * Whether it is official is decided here, never by the manifest.
 */
export type PluginId = string;
export const isOfficial = (id: PluginId): boolean => id.startsWith("official:");
export const isLocal = (id: PluginId): boolean => id.startsWith("local:");
export const isFromGitHub = (id: PluginId): boolean => id.startsWith("github:");
/** Of one from GitHub the repository, and its folder in there. */
export const sourceOf = (id: PluginId): string => (isFromGitHub(id) ? id.slice(id.indexOf(":") + 1) : id.slice(0, id.indexOf(":")));
/** Short enough for an id of a button, and never the same for two. */
export const keyOf = (id: PluginId): string => createHash("sha256").update(id).digest("hex").slice(0, 12);
/** Readable, and never the same for two. */
export const folderOf = (id: PluginId): string => path.join(PLUGINS_DIR, `${id.slice(0, id.indexOf(":"))}-${path.basename(id.slice(id.indexOf(":") + 1)).replace(/[^A-Za-z0-9-]/g, "-").slice(0, 40)}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`);

export function readJson<T>(file: string, schema: z.ZodType<T>, empty: T): T {
  if (!existsSync(file)) return empty;
  try {
    return schema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // Not the error itself: it can quote a key.
    throw new Error(`${path.relative(DATA_DIR, file)} in the data folder cannot be read. Repair or delete it`);
  }
}

/** In one step, so that a crash never leaves half a file. */
export function writeJson(file: string, content: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}`;
  rmSync(temporary, { force: true }); // an old one would keep its permissions
  writeFileSync(temporary, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** Throws while the file cannot be read: a change would throw away what is in it. */
const readState = (): State => readJson(STATE, state, {});

export interface Placed {
  id: PluginId;
  /** Of one from GitHub it is the folder that its versions are in. */
  dir: string;
  entry: Entry;
}

function officialNames(): string[] {
  return existsSync(OFFICIAL_DIR) ? readdirSync(OFFICIAL_DIR).filter((name) => existsSync(path.join(OFFICIAL_DIR, name, MANIFEST))).sort() : [];
}

/** All there are, whether they are on or not. Throws while nobody can say which are on. */
export function allPlaced(): Placed[] {
  const known = readState();
  const official = officialNames().map((name) => ({ id: `official:${name}`, dir: path.join(OFFICIAL_DIR, name) }));
  const local = Object.entries(known).flatMap(([id, { dir }]) => (isLocal(id) && dir ? [{ id, dir }] : []));
  const fromGitHub = Object.keys(known).filter(isFromGitHub).map((id) => ({ id, dir: folderOf(id) }));
  return [...official, ...local, ...fromGitHub].map((one) => ({ ...one, entry: known[one.id] ?? entry.parse({}) }));
}

export function change(id: PluginId, what: Partial<Entry>): void {
  const known = readState();
  writeJson(STATE, { ...known, [id]: { ...(known[id] ?? entry.parse({})), ...what } });
}

/** Its keys go first, then everything else. Returns the folder when something in it cannot be deleted. */
export function forget(id: PluginId): string | undefined {
  const { [id]: _gone, ...others } = readState();
  rmSync(keyFile(id), { force: true });
  writeJson(STATE, others);
  try {
    rmSync(folderOf(id), { recursive: true, force: true });
    return undefined;
  } catch {
    return folderOf(id); // a tool can have left something there that belongs to somebody else
  }
}

const keyFile = (id: PluginId): string => path.join(folderOf(id), "keys.json");
const keys = z.record(z.string(), z.string());

export const readKeys = (id: PluginId): Record<string, string> => readJson(keyFile(id), keys, {});
export const writeKeys = (id: PluginId, all: Record<string, string>): void => writeJson(keyFile(id), all);

/** Made when it is first needed. */
export function dataDirOf(id: PluginId): string {
  const dir = path.join(folderOf(id), "data");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
