// ---------------------------------------------------------------------------
// Local model sessions — a thread whose SDK child talks to a self-hosted
// llama.cpp / llama-swap server (`localLlm` in data/config.json) instead of the
// cloud proxy.
//
// llama.cpp serves Anthropic's `/v1/messages` + `/v1/messages/count_tokens`
// natively, so the bundled Claude Code CLI can point straight at it with
// ANTHROPIC_BASE_URL — no translation proxy. Off by default: only a channel or
// thread with `settings.localModel === true` (set by `/model set` or `/thread`) is
// affected. Thread row first, then the parent, so a thread can opt out under a
// local channel (`false` on the thread wins).
//
// The same setting can name any other server from `modelServers` in
// data/config.json: `settings.localModel === "<name>"`, or "<name>/<model>" for one of
// its `models`. Each has its own address, key and limits. One that cannot be used is an
// error, never a quiet return to the cloud: that would change who gets to read the
// conversation, and what it costs.
//
// Pure apart from reading process.env, .env and data/config.json — no db import, so it
// is testable and importable from the session without widening its module graph.
// ---------------------------------------------------------------------------

import { getAppConfig, type AppConfig } from "./config.js";
import { fillVariables, mapStrings, missingVariable } from "./config-variables.js";
import { currentEnv } from "./current-env.js";
import type { ServerProtocol } from "./model-servers.js";
import { serverProvider } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";

export const DEFAULT_LOCAL_LLM_BASE_URL = "http://localhost:8080";
/** llama-server ignores the name; llama-swap needs the real one in config. */
export const DEFAULT_LOCAL_LLM_MODEL = "local-model";
export const DEFAULT_LOCAL_LLM_CONTEXT = 32768;
export const DEFAULT_LOCAL_LLM_MAX_OUTPUT = 8192;

/** Settings key on `channel_configs.settings`: true (local), a server's name, or false. */
export const LOCAL_MODEL_SETTING = "localModel";

/** The server from `localLlm`, which needs no entry in `modelServers`. */
export const LOCAL_SERVER = "local";

/** Sent to a server without a key, because the CLI does not start without one. */
const NO_KEY = "sk-local";

/** Our own tools in a lean session, where every schema counts. */
export const LOCAL_BRIDGE_TOOLS: readonly string[] = ["send_message", "send_file", "memory_search"];

export interface LocalModelConfig {
  baseUrl: string;
  model: string;
  contextTokens: number;
  maxOutputTokens: number;
  /** Sent instead of the cloud credentials. */
  apiKey: string;
}

/** A server a conversation can run on instead of the cloud, ready to use. */
export interface ModelServer extends LocalModelConfig {
  name: string;
  protocol: ServerProtocol;
  /** Only the basics, for a small context window. */
  lean: boolean;
  emoji: string;
  description: string;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The CLI appends /v1/messages itself; tolerate an OpenAI-style …/v1 value. */
function serverRoot(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function getLocalModelConfig(
  source: NodeJS.ProcessEnv = process.env,
  file: AppConfig["localLlm"] = getAppConfig().localLlm,
): LocalModelConfig {
  return {
    baseUrl: serverRoot(source.LOCAL_LLM_BASE_URL?.trim() || file.baseUrl || DEFAULT_LOCAL_LLM_BASE_URL),
    model: source.LOCAL_LLM_MODEL?.trim() || file.model || DEFAULT_LOCAL_LLM_MODEL,
    contextTokens: positiveInt(source.LOCAL_LLM_CONTEXT, DEFAULT_LOCAL_LLM_CONTEXT),
    maxOutputTokens: positiveInt(source.LOCAL_LLM_MAX_OUTPUT, DEFAULT_LOCAL_LLM_MAX_OUTPUT),
    apiKey: NO_KEY,
  };
}

const MODEL_SEPARATOR = "/";

const serverOf = (name: string): string => name.split(MODEL_SEPARATOR)[0];

/** Do the same people read what both get? All models of a server have one address and one key. Undefined is the cloud. */
export function isSameServer(one: string | undefined, other: string | undefined): boolean {
  return (one && serverOf(one)) === (other && serverOf(other));
}

/** What the config says about a server, or about one of its models. */
function serverEntry(name: string) {
  const { modelServers } = getAppConfig();
  const owner = serverOf(name);
  if (!Object.hasOwn(modelServers, owner)) return undefined;
  const { models, ...server } = modelServers[owner];
  if (name === owner) return server;
  const model = name.slice(owner.length + MODEL_SEPARATOR.length);
  return Object.hasOwn(models, model) ? { ...server, ...models[model] } : undefined;
}

/** Every server that can be named, usable or not, the local one first. Each is followed by its other models. */
function modelServerNames(): string[] {
  const names = Object.entries(getAppConfig().modelServers).flatMap(([server, { models }]) => [
    server,
    ...Object.keys(models).map((model) => `${server}${MODEL_SEPARATOR}${model}`),
  ]);
  return [LOCAL_SERVER, ...names];
}

/**
 * Does this mean a server, also with a model it does not have? Then it must not be taken
 * for anything else. Only where the server has `models`: a proxy can list `openai/gpt-x`
 * next to a server called `openai`.
 */
export function namesServer(name: string): boolean {
  if (name === LOCAL_SERVER) return true;
  const { modelServers } = getAppConfig();
  const owner = serverOf(name);
  return Object.hasOwn(modelServers, owner) && (name === owner || Object.keys(modelServers[owner].models).length > 0);
}

/** Who answers on a server. For one that is not in the config that does not matter: nothing starts on it. */
export function serverAgent(name: string): AgentProvider {
  return serverProvider(serverEntry(name)?.protocol ?? "anthropic");
}

/** Why a server cannot be used, in words for the channel. Undefined when it can. */
export function serverProblem(name: string): string | undefined {
  if (name === LOCAL_SERVER) return undefined;
  const entry = serverEntry(name);
  if (!entry) {
    const owner = serverOf(name);
    return namesServer(name)
      ? `Model server \`${owner}\` has no \`${name.slice(owner.length + MODEL_SEPARATOR.length)}\` under \`models\` in data/config.json.`
      : `Model server \`${name}\` is not in \`modelServers\` in data/config.json.`;
  }
  const variable = missingVariable(entry, currentEnv());
  if (variable) return `Model server \`${name}\` needs \`${variable}\` in .env.`;
  const problem = serverAgent(name).serverProblem?.();
  return problem && `Model server \`${name}\` ${problem}`;
}

/** What to say when a server is given where a model of the main connection belongs. Undefined for any other name. */
export function serverNotModelNote(model: string): string | undefined {
  const name = model.trim().toLowerCase();
  if (!namesServer(name)) return undefined;
  return (
    `\`${name}\` is a model server, and only a thread, a DM or a channel can be on one: ` +
    `\`/model set name:${name}\` there, or \`/thread model:${name}\` for a new thread.`
  );
}

/** The server with this name. Throws its `serverProblem` when it cannot be used. */
export function getModelServer(name: string): ModelServer {
  if (name === LOCAL_SERVER) {
    return {
      ...getLocalModelConfig(),
      name,
      protocol: "anthropic",
      lean: isLeanLocal(),
      emoji: "🏠",
      description: "your own hardware, private and free",
    };
  }
  const entry = serverEntry(name);
  const problem = serverProblem(name);
  if (!entry || problem) throw new Error(problem);

  const { lean, apiKey, baseUrl, ...rest } = fillVariables(entry, currentEnv());
  return {
    ...rest,
    name,
    baseUrl: serverRoot(baseUrl),
    apiKey: apiKey ?? NO_KEY,
    lean: lean ?? rest.contextTokens < LEAN_CONTEXT_THRESHOLD,
  };
}

/** Every server that can be used now. */
export function listModelServers(): ModelServer[] {
  return modelServerNames().filter((name) => !serverProblem(name)).map(getModelServer);
}

/** The same without the local one when nothing about it was set: it can always be named, but may not exist. */
export function listSetUpServers(source: NodeJS.ProcessEnv = process.env): ModelServer[] {
  const hasLocal = Boolean(source.LOCAL_LLM_BASE_URL?.trim() || getAppConfig().localLlm.baseUrl);
  return listModelServers().filter(({ name }) => hasLocal || name !== LOCAL_SERVER);
}

/** Does a row decide for itself? Anything else (unset, garbage) inherits. */
export function hasOwnServer(settings: Record<string, unknown> | undefined): boolean {
  const value = settings?.[LOCAL_MODEL_SETTING];
  return typeof value === "boolean" || (typeof value === "string" && value !== "");
}

/** Name of the server a conversation runs on, thread first, then parent. Undefined is the cloud. */
export function resolveServerName(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): string | undefined {
  const value = (hasOwnServer(own) ? own : parent)?.[LOCAL_MODEL_SETTING];
  if (value === true) return LOCAL_SERVER;
  return typeof value === "string" && value ? value : undefined;
}

/** What to store for a server. `true` for the local one, as before there were others. */
export function serverSetting(name: string): string | true {
  return name === LOCAL_SERVER ? true : name;
}

/** Does a conversation run on any such server, so that no cloud model applies? */
export function resolveLocalModelFlag(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): boolean {
  return resolveServerName(own, parent) !== undefined;
}

/** Where a server is, for people. Only the host, because the rest of an address can hold a key. */
export function serverHost({ baseUrl }: Pick<ModelServer, "baseUrl">): string {
  return (URL.canParse(baseUrl) && new URL(baseUrl).host) || "invalid address";
}

const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A plain word is no key. Hidden, it would be missing in every reply that has it. */
const couldBeKey = (part: string) => part.length >= 8 && /[^a-z]/.test(part);

/**
 * What a server's address has besides the host, in case it holds a key: the path, the
 * query and the user part, and whatever in them could be a key by itself.
 */
function privateParts({ host, pathname, search, searchParams, username, password }: URL): string[] {
  const keys = [...pathname.split("/"), ...searchParams.values(), username, password].filter(couldBeKey);
  return [
    // Not in the middle of another path, such as src/api/anthropic.
    ...(pathname === "/" ? [] : [`(?<=^|[^\\w.@-]|${literally(host)})${literally(pathname)}(?![\\w-])`]),
    ...(password ? [literally(`${username}:${password}`)] : username ? [`(?<![\\w.-])${literally(username)}(?=@)`] : []),
    ...[search, ...keys].filter(Boolean).map(literally),
  ];
}

/** A copy of what an agent said, without its server's key and the private parts of the address: the server's errors can quote them. */
export function hideAddress<T>(said: T, { baseUrl, apiKey = NO_KEY }: Pick<ModelServer, "baseUrl"> & { apiKey?: string }): T {
  const parts = [
    ...(URL.canParse(baseUrl) ? privateParts(new URL(baseUrl)) : []),
    ...(apiKey !== NO_KEY && couldBeKey(apiKey) ? [literally(apiKey)] : []),
  ];
  if (parts.length === 0) return said;
  const pattern = new RegExp(parts.join("|"), "g");
  return mapStrings(said, (text) => text.replace(pattern, "…"));
}

/** What a turn cost. Only the local server is known to be free, and the CLI counts with Claude's prices. */
export function serverCost(name: string): string {
  return name === LOCAL_SERVER ? "local, $0" : `${name}, cost not tracked`;
}

/**
 * Below this window a full session has too little room: the preset, all tools and the
 * notes take 25,000 to 35,000 tokens, and stay when a conversation is summarised. With
 * 65536 the CLI gave up after three summaries in a row, with 131072 it worked.
 */
export const LEAN_CONTEXT_THRESHOLD = 128_000;

/**
 * Lean (short prompt, 6 built-ins + 3 bridged tools) or full (normal preset,
 * skills, project CLAUDE.md, every bridged tool).
 * `LOCAL_LLM_LEAN=on|off|auto` (default auto: lean below LEAN_CONTEXT_THRESHOLD).
 */
export function isLeanLocal(source: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (source.LOCAL_LLM_LEAN ?? "auto").trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(mode)) return true;
  if (["off", "0", "false", "no"].includes(mode)) return false;
  return getLocalModelConfig(source).contextTokens < LEAN_CONTEXT_THRESHOLD;
}

/** What a session is told about its model: "a local model". */
export function describeServerModel({ name, model }: Pick<ModelServer, "name" | "model">): string {
  return name === LOCAL_SERVER ? "a local model" : `the model \`${model}\``;
}

/** Added to a full session's prompt when it does not run on the cloud. */
export function modelServerNote(server: ModelServer): string {
  return [
    "",
    "",
    "## Model limits",
    "",
    `You are running on ${describeServerModel(server)} for simple-to-medium tasks. If the user asks`,
    "for a change to the bot itself, or for work that needs stronger reasoning,",
    "tell them to start a cloud thread for it.",
  ].join("\n");
}
