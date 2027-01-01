// The models a server lists itself, for those with `modelList` in data/config.json:
// how such a list is read, and the last one of each server. Asking for it is in
// server-list-refresh.ts.
//
// The lists are kept in a file too. After a restart, a conversation on one of these
// models has to know how much it takes, also when the server cannot be asked just then.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { getAppConfig, type AppConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";

export interface ListedModel {
  id: string;
  ownedBy?: string;
  contextTokens?: number;
  maxOutputTokens?: number;
}

type ServerEntry = AppConfig["modelServers"][string];

const FILE = join(DATA_DIR, "model-lists.json");

/**
 * An id goes into messages, labels and settings, so nothing that Discord would read as
 * more than text. A `[<server>/<id>]` prefix has to take every one: see thread-model.ts.
 */
const ID = /^[A-Za-z0-9][\w.:@+/-]{0,99}$/;

/** What `task` or `mode` says of a model that a thread can talk to. One that says nothing may be one. */
const TEXT_KINDS = new Set([
  "text-generation", "text-to-text", "image-text-to-text", "conversational",
  "chat", "chat-completion", "completion", "responses",
]);

const text = z.string().optional().catch(undefined);
const tokens = z.number().int().positive().optional().catch(undefined);

/** There is no standard for more than the id and the owner, so each name is one that some API uses. */
const listEntry = z.object({
  id: z.string().regex(ID),
  owned_by: text,
  task: text,
  mode: text,
  context_length: tokens,
  context_window: tokens,
  max_model_len: tokens,
  max_input_tokens: tokens,
  max_completion_tokens: tokens,
  max_output_tokens: tokens,
  max_tokens: tokens,
});

const isTextKind = (kind: string | undefined) => kind === undefined || TEXT_KINDS.has(kind.toLowerCase().replace(/[\s_]+/g, "-"));

const withoutUnset = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

/** The text models in a server's answer. Entries that make no sense are left out. */
export function parseServerList(answer: unknown): ListedModel[] {
  const list = Array.isArray(answer) ? answer : (answer as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw) => {
    const { success, data: entry } = listEntry.safeParse(raw);
    if (!success || !isTextKind(entry.task ?? entry.mode)) return [];
    return [withoutUnset({
      id: entry.id,
      ownedBy: entry.owned_by,
      contextTokens: entry.context_length ?? entry.context_window ?? entry.max_model_len ?? entry.max_input_tokens,
      maxOutputTokens: entry.max_completion_tokens ?? entry.max_output_tokens ?? entry.max_tokens,
    })];
  });
}

// ---------------------------------------------------------------------------
// The last list of each server
// ---------------------------------------------------------------------------

const savedLists = z.record(
  z.string(),
  z.array(z.object({ id: z.string().regex(ID), ownedBy: text, contextTokens: tokens, maxOutputTokens: tokens })),
);

let lists: Record<string, ListedModel[]> | undefined;

/** Which list it is: another address in the config is another one. Hashed, because an address can hold a key. */
export function listKey(name: string, { baseUrl, modelList }: Pick<ServerEntry, "baseUrl" | "modelList">): string {
  return createHash("sha256").update(JSON.stringify([name, baseUrl, modelList?.url ?? null])).digest("hex").slice(0, 16);
}

function readSaved(): Record<string, ListedModel[]> {
  try {
    return savedLists.parse(JSON.parse(readFileSync(FILE, "utf8")));
  } catch {
    // Not there yet, or not usable. The next answer of the server replaces it.
    return {};
  }
}

/** What the server listed last, however long ago. Undefined when it never did. */
export function lastList(name: string, entry: ServerEntry): ListedModel[] | undefined {
  lists ??= readSaved();
  const all = lists[listKey(name, entry)];
  const owner = entry.modelList?.ownedBy?.toLowerCase();
  return owner === undefined ? all : all?.filter(({ ownedBy }) => ownedBy?.toLowerCase() === owner);
}

/** Keep a new list, and forget those of servers that are no longer in the config. Throws when it cannot be saved, but it counts until the restart. */
export function keepList(name: string, entry: ServerEntry, models: ListedModel[]): void {
  const known = new Set(Object.entries(getAppConfig().modelServers).map(([server, each]) => listKey(server, each)));
  const others = Object.entries(lists ?? readSaved()).filter(([key]) => known.has(key));
  lists = { ...Object.fromEntries(others), [listKey(name, entry)]: models };
  const temporary = `${FILE}.tmp`;
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(temporary, `${JSON.stringify(lists)}\n`, { mode: 0o600 });
  renameSync(temporary, FILE);
}

/** Read the file again, as after a restart. Use `resetServerLists()`. */
export function forgetLists(): void {
  lists = undefined;
}
