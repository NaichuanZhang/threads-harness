// ---------------------------------------------------------------------------
// Plugins from GitHub: what an address leads to, and what is newer
//
// Nothing here switches anything on. A new plugin is off until the operator turns it on, and
// a new version waits until they take it, so what runs is always what they were shown.
// ---------------------------------------------------------------------------

import { rmSync } from "node:fs";
import { z } from "zod";
import { createLogger } from "../logging/logger.js";
import { fingerprintOf } from "../skills/folder.js";
import { parseGitHubAddress, type GitHubAddress } from "../skills/github-address.js";
import { fetchFolder, folderWith, type FetchedFolder, type Tree } from "../skills/github.js";
import { MANIFEST, readPlugin, type Plugin } from "./manifest.js";
import { allPlaced, change, forget, isFromGitHub, type PluginId } from "./store.js";
import { isIntact, keepFiles, readVersions, writeVersions, type Version, type Versions } from "./versions.js";

const log = createLogger("plugins");

const API = "https://api.github.com";
const API_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Whose repository
// ---------------------------------------------------------------------------

const repository = z.object({ id: z.number(), full_name: z.string().regex(/^[^/\s]+\/[^/\s]+$/) });

interface Repository {
  number: number;
  name: string;
}

/** Without a token first: most are public, and GitHub need not know who asks. Throws with why there is no answer. */
async function askGitHub(what: string): Promise<Repository> {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const answer = await ask(what);
  const second = token && !answer.ok ? await ask(what, token) : answer;
  if (!second.ok) throw new Error(second.status === 404 ? "there is no such repository, or it is private" : [403, 429].includes(second.status) ? "it takes no more questions for now" : `it answered ${second.status}`);
  const { id, full_name } = repository.parse(await second.json());
  return { number: id, name: full_name };
}

async function ask(what: string, token?: string): Promise<Response> {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "threads-harness", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  try {
    return await fetch(`${API}/${what}`, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  } catch {
    throw new Error("it does not answer");
  }
}

// ---------------------------------------------------------------------------
// What is there
// ---------------------------------------------------------------------------

const CLAUDE_ONLY = "This is a plugin for Claude Code, which has its commands and hooks elsewhere. Its skills can be used: `/skills add-github` takes the address of the folder of one";

function pluginFolder(tree: Tree, start: string): string {
  const isForClaude = tree.hasFolder(start ? `${start}/.claude-plugin` : ".claude-plugin");
  return folderWith(tree, start, MANIFEST, "plugins", isForClaude ? { none: CLAUDE_ONLY } : {});
}

export interface FetchedPlugin extends FetchedFolder {
  plugin: Plugin;
}

/** One commit of it in a temporary folder, which the caller removes. Throws with a reason for people. */
export async function fetchPlugin(address: GitHubAddress): Promise<FetchedPlugin> {
  const found = await fetchFolder(address, pluginFolder);
  try {
    return { ...found, plugin: readPlugin(found.dir) };
  } catch (err) {
    rmSync(found.dir, { recursive: true, force: true });
    throw err;
  }
}

/** `new`: it is there, and off. `same`: nothing is newer. `next`: a version waits for the operator. */
export interface Brought {
  id: PluginId;
  what: "new" | "same" | "next";
}

/** From an address that somebody typed. One that is there already is offered the version it leads to. */
export async function addFromGitHub(url: string): Promise<Brought> {
  const address = parseGitHubAddress(url, MANIFEST);
  const known = await askGitHub(`repos/${address.owner}/${address.repo}`).catch((err: Error) => {
    log.warn(`GitHub does not say whose repository ${address.owner}/${address.repo} is: ${err.message}`);
    return undefined;
  });
  return withFetched(address, (found) => {
    const id = idOf(address, found.folder, known);
    const isPlaced = allPlaced().some((one) => one.id === id), left = readVersions(id);
    if (left?.number !== undefined && left.number !== known?.number) {
      if (!known) throw new Error("GitHub does not say whether this is still the same repository. Try again later");
      if (isPlaced) throw new Error(`${known.name} is another repository now than the one this plugin is from. If you trust it, remove the plugin first`);
      forget(id); // the keys that are left were not for this one
    }
    // Without an entry it is a new one, whatever is left of it on the disk.
    return put(id, isPlaced ? left : undefined, found, known, `${address.owner}/${address.repo}`);
  });
}

/** What the branch has now. By GitHub's number, so that a new name of the repository changes nothing. */
export async function lookForUpdate(id: PluginId): Promise<Brought> {
  const before = readVersions(id);
  if (!before) throw new Error("Nobody knows where it is from. Add it again");
  const known = await (before.number === undefined
    ? askGitHub(`repos/${before.used.repository}`).catch(() => undefined)
    : askGitHub(`repositories/${before.number}`).catch((err: Error) => { throw new Error(`GitHub says nothing about its repository: ${err.message}`); }));
  const name = known?.name ?? before.used.repository;
  const [owner = "", repo = ""] = name.split("/");
  const address = { owner, repo, ref: before.used.ref, rest: before.folder.split("/").filter(Boolean) };
  return withFetched(address, (found) => {
    if (found.folder !== before.folder) throw new Error(`It is in the folder ${found.folder} now. ${MOVED}`);
    const now = readVersions(id);
    if (!now) throw new Error("It was removed meanwhile");
    return put(id, now, found, known, name);
  }).catch((err: Error) => {
    throw /^There (?:is no (?:folder|plugin\.json)|are several)/.test(err.message) ? new Error(`${err.message}. If its author moved it: ${MOVED}`) : err;
  });
}

const MOVED = "Remove this one, add it from its new folder, and give it its settings again";

async function withFetched(address: GitHubAddress, use: (found: FetchedPlugin) => Brought): Promise<Brought> {
  const found = await fetchPlugin(address);
  try {
    return use(found);
  } finally {
    rmSync(found.dir, { recursive: true, force: true });
  }
}

/** The same repository can be there under the name it had before. */
function idOf({ owner, repo }: GitHubAddress, folder: string, known: Repository | undefined): PluginId {
  const isSame = (id: PluginId) => {
    const versions = readable(id);
    return known !== undefined && versions?.number === known.number && versions.folder === folder;
  };
  return allPlaced().map(({ id }) => id).find((id) => isFromGitHub(id) && isSame(id)) ?? `github:${`${owner}/${repo}`.toLowerCase()}${folder ? `/${folder}` : ""}`;
}

function readable(id: PluginId): Versions | undefined {
  try {
    return readVersions(id);
  } catch {
    return undefined;
  }
}

function put(id: PluginId, before: Versions | undefined, found: FetchedPlugin, known: Repository | undefined, typed: string): Brought {
  const { dir, folder, ref, commit, committedAt, isOnlyNumber, plugin } = found;
  const hash = fingerprintOf(dir);
  const isSame = hash === before?.used.hash;
  // The files are the ones that were shown before, so they can take the place of what is there
  // when something was changed in that folder.
  const files = isSame && isIntact(id, before.used) ? before.used.files : keepFiles(id, dir, { commit, hash });
  const version: Version = { repository: known?.name ?? typed, ref, commit, committedAt: committedAt.toISOString(), isOnlyNumber, hash, name: plugin.name, version: plugin.version, files };
  const number = before?.number ?? known?.number;
  const shared = { folder, ...(number === undefined ? {} : { number }), ...(before?.kept ? { kept: before.kept } : {}) };
  log.info("Plugin fetched", { id, commit });
  if (!before) {
    writeVersions(id, { ...shared, used: version });
    change(id, { on: false }); // also when somebody deleted its folder while it was on
    return { id, what: "new" };
  }
  // A new name of the repository is only noted with new files: then the card tells it, and asks.
  writeVersions(id, isSame ? { ...shared, used: { ...version, repository: before.used.repository } } : { ...shared, used: before.used, next: version });
  return { id, what: isSame ? "same" : "next" };
}
