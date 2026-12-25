// Codex's model ids. In the bot they all start with `codex/`: the prefix is what
// sends a thread to Codex, so a proxy that also lists `gpt-…` models for Claude's
// CLI is never confused with it.

import { tmpdir } from "node:os";
import type { ProviderModel } from "../types.js";
import { withAppServer } from "./app-server.js";
import { codexAuth } from "./auth.js";

export const CODEX_PREFIX = "codex/";

/** Whatever model Codex itself recommends. */
export const CODEX_DEFAULT_MODEL = `${CODEX_PREFIX}default`;

/** People wait for the list, also when they choose a Claude model. */
const LIST_WITHIN_MS = 10_000;

/** The id Codex knows it by. Undefined means "use your default". */
export function codexModelId(model: string): string | undefined {
  return model === CODEX_DEFAULT_MODEL ? undefined : model.slice(CODEX_PREFIX.length);
}

export async function listCodexModels(): Promise<ProviderModel[] | undefined> {
  if (codexAuth() === "none") return undefined;
  const { data } = await withAppServer(
    tmpdir(),
    (codex) => codex.request<{ data: { model: string }[] }>("model/list"),
    LIST_WITHIN_MS,
  );
  return [CODEX_DEFAULT_MODEL, ...data.map(({ model }) => `${CODEX_PREFIX}${model}`)].map((id) => ({ id, mode: "chat" }));
}
