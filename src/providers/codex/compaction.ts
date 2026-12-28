// When a conversation with Codex is summarised. The bot asks for it before a turn
// (`compactIfFull` in session.ts), at a percentage of the model's whole window. Codex
// tells that window only while it runs, and without a percentage it decides itself.

import { compactAtPercent, DEFAULT_COMPACT_PCT } from "../../sdk/env.js";
import type { Compaction } from "../types.js";

/**
 * Codex keeps the rest of a model's window for itself: it reports 31129 for 32768. A
 * model it does not know never gets more than 258400, which it reports with the first
 * turn. Both measured with Codex 0.180.0.
 */
const OWN_SHARE = 0.95;

export const codexCompaction: Compaction = {
  limit: ({ window }, percent) => (window === undefined || percent === undefined ? undefined : Math.floor((window * percent) / 100)),
  windowCap: () => undefined,
  serverRoom: ({ contextTokens }) => ({ window: Math.floor(contextTokens * OWN_SHARE) }),
  // Never measured.
  leftAfter: () => undefined,
  advice({ server }) {
    const percent = compactAtPercent();
    if (percent !== undefined && percent < DEFAULT_COMPACT_PCT) {
      return `Raise \`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE\` (now ${percent}) in .env and restart the bot. It counts for Codex too.`;
    }
    return server
      ? `Raise \`contextTokens\` of \`${server.name}\` in data/config.json if the server takes more. Shorter CLAUDE.md files help too.`
      : "Shorten the CLAUDE.md files, or use a model with a larger context window.";
  },
};
