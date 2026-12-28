// When a conversation with Codex is summarised. The bot asks for it before a turn
// (`compactIfFull` in session.ts), at a share of the model's whole window. Codex tells
// that window only while it runs.

import { compactAtPercent, DEFAULT_COMPACT_PCT } from "../../sdk/env.js";
import { canGoHigher, RAISE_IT, wantedTokens } from "../compact-at.js";
import type { Compaction } from "../types.js";

/**
 * Codex keeps the rest of a model's window for itself: it reports 31129 for 32768. A
 * model it does not know never gets more than 258400, which it reports with the first
 * turn. Both measured with Codex 0.180.0.
 */
const OWN_SHARE = 0.95;

/**
 * Below this, a conversation could be summarised before every turn. A guess: what stays
 * after a summary was never measured. At most half of a small window.
 */
const LEAST = 60_000;

export const codexCompaction: Compaction = {
  limit({ window }, at) {
    if (window === undefined) return undefined;
    if (at !== "env") return Math.max(wantedTokens(window, at), Math.min(LEAST, Math.floor(window / 2)));
    const percent = compactAtPercent();
    return percent === undefined ? undefined : Math.floor((window * percent) / 100);
  },
  cloudRoom: (window) => ({ window }),
  serverRoom: ({ contextTokens }) => ({ window: Math.floor(contextTokens * OWN_SHARE) }),
  leftAfter: () => undefined,
  advice({ server, window, compactAt }) {
    const percent = compactAtPercent();
    if (compactAt === "env" && percent !== undefined && percent < DEFAULT_COMPACT_PCT) {
      return `Raise \`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE\` (now ${percent}) in .env and restart the bot, or set a share with \`/autocompact\`. It counts for Codex too.`;
    }
    const room = server ? codexCompaction.serverRoom(server) : { window };
    if (canGoHigher(codexCompaction.limit(room, compactAt ?? "usual"), room.window)) return RAISE_IT;
    return server
      ? `Raise \`contextTokens\` of \`${server.name}\` in data/config.json if the server takes more. Shorter CLAUDE.md files help too.`
      : "Shorten the CLAUDE.md files, or use a model with a larger context window.";
  },
};
