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

/** A client for a model server that speaks the Messages API. It gets that server's key and never the bot's. */
export function serverClient({ baseUrl, apiKey }: { baseUrl: string; apiKey: string }): Anthropic {
  return new Anthropic({ baseURL: baseUrl, apiKey, authToken: apiKey });
}
