// ---------------------------------------------------------------------------
// Shared Anthropic client — singleton used by all modules
// ---------------------------------------------------------------------------

import Anthropic from "@anthropic-ai/sdk";

/**
 * Shared Anthropic client configured from environment variables.
 * Reuses a single instance across the model router and other callers.
 */
export const anthropicClient = new Anthropic({
  baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
  apiKey: process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY,
});

/** The headers that ANTHROPIC_CUSTOM_HEADERS sets, one `name: value` per line. They can hold the bot's own key. */
const ownHeaders = (): string[] =>
  (process.env.ANTHROPIC_CUSTOM_HEADERS ?? "").split("\n").flatMap((line) => (line.includes(":") ? [line.slice(0, line.indexOf(":")).trim()] : []));

/**
 * A client for a model server that speaks the Messages API. It gets that server's key and
 * nothing of the bot's connection.
 */
export function serverClient({ baseUrl, apiKey }: { baseUrl: string; apiKey: string }): Anthropic {
  return new Anthropic({
    baseURL: baseUrl,
    apiKey,
    authToken: apiKey,
    // The client adds those of the environment by itself, and they win over the key.
    defaultHeaders: { ...Object.fromEntries(ownHeaders().map((name) => [name.toLowerCase(), null])), "x-api-key": apiKey, authorization: `Bearer ${apiKey}` },
    // The key and the conversation are for the address in the config only.
    fetchOptions: { redirect: "manual" },
    // It would wait as long as the server says before it tries again, an hour for example.
    maxRetries: 0,
  });
}
