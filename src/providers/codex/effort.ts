// What Codex uses when the bot does not say: its model, and how hard that thinks.
//
// Codex stores the effort with the conversation. The last one asked for stays,
// also after a restart, and "none given" means "as before". Going back to the
// default therefore means asking for the default by name. The model works the same.

import type { AppServer } from "./app-server.js";

/** For a model Codex does not list. */
const FALLBACK = "medium";

interface ListedModel {
  model: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
}

const listed = async (codex: AppServer): Promise<ListedModel[]> =>
  (await codex.request<{ data: ListedModel[] }>("model/list", { includeHidden: true })).data;

/** The operator's own setting in Codex's config.toml, else the one Codex recommends. Undefined when it names none. */
export async function usualModel(codex: AppServer, cwd: string): Promise<string | undefined> {
  const { config } = await codex.request<{ config?: { model?: string | null } }>("config/read", { cwd });
  return config?.model || (await listed(codex)).find(({ isDefault }) => isDefault)?.model;
}

/** The operator's own setting in Codex's config.toml, else what Codex recommends for the model. */
export async function usualEffort(codex: AppServer, cwd: string, model: string | undefined): Promise<string> {
  const { config } = await codex.request<{ config?: { model_reasoning_effort?: string | null } }>("config/read", { cwd });
  if (config?.model_reasoning_effort) return config.model_reasoning_effort;
  return (await listed(codex)).find((entry) => entry.model === model)?.defaultReasoningEffort ?? FALLBACK;
}
