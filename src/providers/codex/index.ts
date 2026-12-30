// OpenAI's Codex, through its app-server.

import type { AgentProvider } from "../types.js";
import { askCodex } from "./ask.js";
import { codexAuth, codexStatus } from "./auth.js";
import { codexCompaction } from "./compaction.js";
import { codexBinary } from "./install.js";
import { CODEX_DEFAULT_MODEL, CODEX_PREFIX, listCodexModels } from "./models.js";
import { forkCodexThread, startCodex } from "./session.js";

export const codex: AgentProvider = {
  id: "codex",
  label: "Codex",
  mark: "🟠",
  modelPrefix: CODEX_PREFIX,
  serverProtocol: "openai-responses",
  serverProblem: () => (codexBinary() ? undefined : "needs Codex. Run `npm run codex:setup -- --no-login` on the bot's machine."),
  auth: () => codexAuth(),
  status: codexStatus,
  isReady: () => codexAuth() !== "none",
  setupCommand: "npm run codex:setup",
  builtinModels: () => [CODEX_DEFAULT_MODEL],
  listModels: listCodexModels,
  // OpenAI decides itself how long it keeps a conversation cached.
  tuningDefault: (kind) => (kind === "effort" ? {} : undefined),
  reportsCost: false,
  compaction: codexCompaction,
  keepsWalls: false,
  start: startCodex,
  fork: forkCodexThread,
  ask: askCodex,
};
