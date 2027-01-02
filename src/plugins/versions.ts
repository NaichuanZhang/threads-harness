// ---------------------------------------------------------------------------
// The versions of a plugin from GitHub that are on this machine
//
//   versions.json     which one is used, the one before it, and one that waits for the operator
//   versions/<name>/  the files of each
//
// Each has a folder of its own, so an agent that is at work goes on with the files it began
// with. This is not in state.json, because a bot from before there were such plugins would
// drop what it does not know from there.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { fingerprintOf } from "../skills/folder.js";
import { readJson, writeJson } from "../shared/json-file.js";
import { folderOf, type PluginId } from "./store.js";

const version = z.object({
  /** `owner/name`, as GitHub calls it now. */
  repository: z.string(),
  /** What the address named: `HEAD`, `refs/heads/…`, `refs/tags/…` or a commit. */
  ref: z.string(),
  commit: z.string(),
  committedAt: z.string(),
  /** Nobody can say that the commit is from this repository, see fetchFolder(). */
  isOnlyNumber: z.boolean().default(false),
  /** Of all its files. Another commit can have the same ones. */
  hash: z.string(),
  name: z.string(),
  version: z.string(),
  /** Its folder in versions/. */
  files: z.string().regex(/^[0-9a-f]+-[0-9a-f]+$/),
});
export type Version = z.infer<typeof version>;

const versions = z.object({
  /** GitHub's own for the repository. A name can be somebody else's later. Missing while GitHub did not say it. */
  number: z.number().optional(),
  /** Where the plugin is in the repository. Empty: the root. */
  folder: z.string(),
  used: version,
  kept: version.optional(),
  next: version.optional(),
});
export type Versions = z.infer<typeof versions>;

const fileOf = (id: PluginId): string => path.join(folderOf(id), "versions.json");
const versionsDir = (id: PluginId): string => path.join(folderOf(id), "versions");
export const filesDir = (id: PluginId, { files }: Version): string => path.join(versionsDir(id), files);

/** Undefined when it was never installed. Throws when the file cannot be read. */
export const readVersions = (id: PluginId): Versions | undefined => readJson<Versions | undefined>(fileOf(id), versions, undefined);

/** From here on it counts. What it replaces stays on the disk, because an agent can be at work with it. */
export function writeVersions(id: PluginId, all: Versions): void {
  writeJson(fileOf(id), all);
}

/** At the start of the bot, when no agent has any. Throws when nobody can say which versions are named. */
export function clearOldFiles(id: PluginId): void {
  const all = readVersions(id);
  if (!all || !existsSync(versionsDir(id))) return;
  const named = [all.used, all.kept, all.next].map((one) => one?.files);
  for (const folder of readdirSync(versionsDir(id))) if (!named.includes(folder)) rmSync(path.join(versionsDir(id), folder), { recursive: true, force: true });
}

/** Whether its folder is as it was fetched. A program can have written into it. */
export function isIntact(id: PluginId, version: Version): boolean {
  try {
    return fingerprintOf(filesDir(id, version)) === version.hash;
  } catch {
    return false;
  }
}

/** Copies what was fetched. It is used once writeVersions() names it. */
export function keepFiles(id: PluginId, source: string, { commit, hash }: Pick<Version, "commit" | "hash">): string {
  const files = `${commit.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
  const dir = path.join(versionsDir(id), files);
  mkdirSync(versionsDir(id), { recursive: true, mode: 0o700 });
  try {
    cpSync(source, dir, { recursive: true, verbatimSymlinks: true }); // or links would lead to where they were fetched
    if (fingerprintOf(dir) !== hash) throw new Error("The disk with the bot's data cannot keep its files as they are");
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return files;
}

export const OLD_BUTTON = "This button is from another version. Use the ones here";

/** `files`: of the version that the operator was shown. */
export function useNext(id: PluginId, files: string): Versions {
  const all = readVersions(id);
  if (all?.next?.files !== files) throw new Error(OLD_BUTTON);
  const { next, kept: _older, ...rest } = all;
  // Both are from the same repository, whatever it was called before.
  return saved(id, { ...rest, used: next, kept: { ...all.used, repository: next.repository } });
}

export function dropNext(id: PluginId, files: string): Versions {
  const all = readVersions(id);
  if (all?.next?.files !== files) throw new Error(OLD_BUTTON);
  const { next: _next, ...rest } = all;
  return saved(id, rest);
}

/** The one before the last update waits for a yes like any other: the operator sees again what it runs. */
export function offerKept(id: PluginId, files: string): Versions {
  const all = readVersions(id);
  if (all?.kept?.files !== files) throw new Error(OLD_BUTTON);
  return saved(id, { ...all, next: all.kept });
}

function saved(id: PluginId, all: Versions): Versions {
  writeVersions(id, all);
  return all;
}
