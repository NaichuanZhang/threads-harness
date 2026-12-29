// Asks the model servers with `modelList` in data/config.json for their models. What
// they said is in server-lists.ts. Never throws: a server that fails keeps its last
// list, and the reason is in the log.

import { createLogger } from "../logging/logger.js";
import { getAppConfig, type AppConfig } from "./config.js";
import { fillVariables, missingVariable } from "./config-variables.js";
import { currentEnv } from "./current-env.js";
import { hideAddress, isUnlisted, serverNamed, serverOf, serverRoot } from "./local-model.js";
import { forgetLists, keepList, lastList, listKey, parseServerList } from "./server-lists.js";

type ServerEntry = AppConfig["modelServers"][string];

const FRESH_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 30_000;
/** A command waits for this at most. */
const REQUEST_TIMEOUT_MS = 5_000;

const log = createLogger("models");

/** When (ms) each list may be asked for again. */
const nextAt = new Map<string, number>();
const running = new Map<string, Promise<void>>();

async function fetchList(url: string, apiKey: string | undefined) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}`, "x-api-key": apiKey } : {}) },
    // The key is for the address in the config only.
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const models = parseServerList(await response.json());
  if (models.length === 0) throw new Error("there is no text model in the answer");
  return models;
}

/** What went wrong. The reason of a failed request is in its cause. */
function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

async function refresh(name: string, entry: ServerEntry): Promise<void> {
  const { baseUrl, apiKey, modelList } = fillVariables(entry, currentEnv());
  const url = modelList?.url ?? `${serverRoot(baseUrl)}/v1/models`;
  const key = listKey(name, entry);
  try {
    const models = await fetchList(url, apiKey);
    nextAt.set(key, Date.now() + FRESH_MS);
    keepList(name, entry, models);
    const usable = lastList(name, entry)?.length ?? 0;
    if (usable > 0) log.info(`Model server \`${name}\` lists ${usable} models`);
    else log.warn(`Model server \`${name}\` lists ${models.length} models, but \`ownedBy\` in data/config.json fits none of them`);
  } catch (err: unknown) {
    nextAt.set(key, Math.max(nextAt.get(key) ?? 0, Date.now() + FAILURE_BACKOFF_MS));
    log.warn(`The list of model server \`${name}\` could not be read: ${hideAddress(reasonOf(err), { baseUrl: url, apiKey })}`);
  }
}

/** Many who ask at once, such as autocomplete at every key, share one request. */
function refreshOnce(name: string, entry: ServerEntry): Promise<void> {
  const key = listKey(name, entry);
  const request = running.get(key) ?? refresh(name, entry).finally(() => running.delete(key));
  running.set(key, request);
  return request;
}

/** Bring the lists up to date that are older than five minutes. `force`: whatever their age. `server`: only that one. */
export async function refreshServerLists({ force = false, server }: { force?: boolean; server?: string } = {}): Promise<void> {
  const due = Object.entries(getAppConfig().modelServers).filter(
    ([name, entry]) =>
      entry.modelList !== undefined &&
      (server === undefined || server === name) &&
      missingVariable(entry, currentEnv()) === undefined &&
      (force || Date.now() >= (nextAt.get(listKey(name, entry)) ?? 0)),
  );
  await Promise.all(due.map(([name, entry]) => refreshOnce(name, entry)));
}

/** The same in the background, for whoever cannot wait. */
export function warmServerLists(): void {
  void refreshServerLists().catch((err: unknown) => log.error("Could not refresh the lists of the model servers", err));
}

/** Before a model is refused because its server does not list it: the server may have it since. */
export async function askAboutUnlisted(typed: string): Promise<void> {
  const name = serverNamed(typed);
  if (name && isUnlisted(name)) await refreshServerLists({ force: true, server: serverOf(name) });
}

/** Test hook: as after a restart, with nothing but the file. */
export function resetServerLists(): void {
  nextAt.clear();
  forgetLists();
}
