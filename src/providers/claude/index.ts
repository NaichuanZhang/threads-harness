// Claude, through the Claude Agent SDK and the CLI it brings along.

import type { AgentProvider } from "../types.js";
import { askClaude } from "./ask.js";
import { claudeAuth, claudeStatus, claudeTuningDefault } from "./auth.js";
import { builtinModelIds, listClaudeModels } from "./models.js";
import { startClaude } from "./session.js";
import { forkTranscript } from "./transcripts.js";

export const claude: AgentProvider = {
  id: "claude",
  label: "Claude",
  auth: () => claudeAuth(),
  status: () => claudeStatus(),
  builtinModels: builtinModelIds,
  listModels: listClaudeModels,
  tuningDefault: (kind) => claudeTuningDefault(kind),
  start: startClaude,
  fork: forkTranscript,
  ask: (question) => askClaude(question),
};
