// Claude's model ids, and the list its API or proxy offers.

import type Anthropic from "@anthropic-ai/sdk";
import { pickSdkEnv } from "../../sdk/env.js";
import { bareName, parseModelFamily } from "../../shared/model-id.js";
import type { ProviderModel } from "../types.js";
import { claudeAuth, hasDirectApi } from "./auth.js";
import { anthropicClient } from "./client.js";

const REQUEST_TIMEOUT_MS = 5000; // 5s — matches mem9; never awaited on the autocomplete path

/** Used when the catalog cannot be read. The first entry is the default model. */
const BUILTIN_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const;

/** Bedrock-style proxies list Claude models under this prefix. */
const PROXY_MODEL_PREFIX = "anthropic.";

/** True when requests go to Anthropic's own API rather than a proxy. */
export function isAnthropicApi(env: NodeJS.ProcessEnv = process.env): boolean {
  const baseUrl = env.ANTHROPIC_BASE_URL;
  if (!baseUrl) return true;
  try {
    return new URL(baseUrl).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

/** The same for conversations, which can have an address of their own. A cloud account beats both. */
export function isBehindProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const baseUrl = pickSdkEnv(env, "ANTHROPIC_BASE_URL") ?? env.ANTHROPIC_BASE_URL;
  return claudeAuth(env) !== "cloud" && !isAnthropicApi({ ANTHROPIC_BASE_URL: baseUrl });
}

/**
 * Model ids to fall back on, in the form the configured endpoint accepts.
 * Read at call time, like every other endpoint setting here.
 */
export function builtinModelIds(): string[] {
  return isAnthropicApi()
    ? [...BUILTIN_MODELS]
    : BUILTIN_MODELS.map((id) => `${PROXY_MODEL_PREFIX}${id}`);
}

/**
 * Parse a LiteLLM / Anthropic `/v1/models` response into ProviderModel entries.
 * Pure and defensive — malformed entries are dropped rather than throwing.
 */
export function parseModelsResponse(json: unknown): ProviderModel[] {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];

  const models: ProviderModel[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id.length === 0) continue;

    models.push({
      id: raw.id,
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
      maxInputTokens:
        typeof raw.max_input_tokens === "number" ? raw.max_input_tokens : undefined,
      // Anthropic calls the output limit max_tokens; LiteLLM max_output_tokens.
      maxOutputTokens: [raw.max_output_tokens, raw.max_tokens].find((n) => typeof n === "number"),
    });
  }
  return models;
}

/** Every Claude model takes this many tokens from version 5 on. */
const WINDOW_SINCE_5 = 1_000_000;
/** What LiteLLM says of a Claude model that it does not know yet. */
const PROXY_GUESS = 200_000;

/**
 * Put right the size of models that a proxy only guesses, or its conversations would be
 * summarised far too early. A list that has a model in two sizes knows what it says. For
 * a proxy that really takes no more, there is `modelWindows` in data/config.json.
 */
export function withKnownWindows(models: readonly ProviderModel[]): ProviderModel[] {
  const hasLarger = ({ id, maxInputTokens = 0 }: ProviderModel) =>
    models.some((other) => bareName(other.id) === bareName(id) && (other.maxInputTokens ?? 0) > maxInputTokens);
  return models.map((model) => {
    const [major] = parseModelFamily(model.id)?.version ?? [0];
    const isGuess = (model.maxInputTokens ?? PROXY_GUESS) === PROXY_GUESS;
    return major >= 5 && isGuess && !hasLarger(model) ? { ...model, maxInputTokens: WINDOW_SINCE_5 } : model;
  });
}

/** Read the catalog from Anthropic's own API. Exported for tests. */
export async function fetchAnthropicModels(client: Pick<Anthropic, "models">): Promise<ProviderModel[]> {
  const page = await client.models.list(
    { limit: 1000 },
    { timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 },
  );
  return parseModelsResponse(page);
}

/** Read the catalog from a LiteLLM-style proxy. */
async function fetchProxyModels(baseUrl: string): Promise<ProviderModel[]> {
  const token = process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY;
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/models`, {
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}`, "x-api-key": token } : {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return parseModelsResponse(await response.json());
}

/** Reads the environment on every call, so that changes and tests take effect. */
export async function listClaudeModels(): Promise<ProviderModel[] | undefined> {
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  if (baseUrl && !isAnthropicApi()) return withKnownWindows(await fetchProxyModels(baseUrl));
  return hasDirectApi() ? fetchAnthropicModels(anthropicClient) : undefined;
}
