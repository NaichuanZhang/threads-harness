// Claude, through the Claude Agent SDK and the CLI it brings along.

import type { AgentProvider } from "../types.js";
import { askClaude } from "./ask.js";
import { claudeAuth, claudeStatus, claudeTuningDefault } from "./auth.js";
import { claudeCompaction } from "./compaction.js";
import { builtinModelIds, isBehindProxy, listClaudeModels } from "./models.js";
import { startClaude } from "./session.js";
import { forkTranscript } from "./transcripts.js";
import { shellProblem } from "./walls.js";

export const claude: AgentProvider = {
  id: "claude",
  label: "Claude",
  via: () => (isBehindProxy() ? "proxy" : undefined),
  modelPrefix: "",
  serverProtocol: "anthropic",
  auth: () => claudeAuth(),
  status: () => claudeStatus(),
  // The CLI comes with the bot, and a session says what is missing.
  isReady: () => true,
  builtinModels: builtinModelIds,
  listModels: listClaudeModels,
  tuningDefault: (kind, scheduled) => claudeTuningDefault(kind, process.env, scheduled),
  reportsCost: true,
  keepsWalls: true,
  shellProblem,
  compaction: claudeCompaction,
  start: startClaude,
  fork: forkTranscript,
  ask: (question) => askClaude(question),
};
