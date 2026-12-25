// How hard Codex thinks when `/effort` is not set.
//
// Codex stores the effort with the conversation. The last one asked for stays,
// also after a restart, and "none given" means "as before". Going back to the
// default therefore means asking for the default by name.

import type { AppServer } from "./app-server.js";

/** For a model Codex does not list. */
const FALLBACK = "medium";

/** The operator's own setting in Codex's config.toml, else what Codex recommends for the model. */
export async function usualEffort(codex: AppServer, cwd: string, model: string | undefined): Promise<string> {
  const { config } = await codex.request<{ config?: { model_reasoning_effort?: string | null } }>("config/read", { cwd });
  if (config?.model_reasoning_effort) return config.model_reasoning_effort;
  const { data } = await codex.request<{ data: { model: string; defaultReasoningEffort?: string }[] }>("model/list", {
    includeHidden: true,
  });
  return data.find((entry) => entry.model === model)?.defaultReasoningEffort ?? FALLBACK;
}
