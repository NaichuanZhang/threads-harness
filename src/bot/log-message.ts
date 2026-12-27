// What a person said, in the conversation tables: /history, the archive and the
// history tools read it there. The agent's side is written by its session.

import { resolveSession } from "../agent/sessions.js";
import { addMessage, messageLoggedAt } from "../db/index.js";

export interface SaidHere {
  text: string;
  userId: string;
  sessionThreadId?: string;
  channelId: string;
  guildId?: string;
  isDM: boolean;
  discordMessageId?: string;
}

export interface Logged {
  /** The conversation row it is in, for the answer. */
  logSessionId?: string;
  loggedAt?: number;
}

/** Never throws: without it there is still an answer. `sideSession` for a side question. */
export function logUserMessage(said: SaidHere, sideSession?: string): Logged {
  const { text, userId, sessionThreadId, channelId, guildId, isDM, discordMessageId } = said;
  let logSessionId: string | undefined;
  try {
    logSessionId = resolveSession({ threadId: sessionThreadId, channelId, userId, guildId, isDM }).id;
    // A message that a restart brought back is there already.
    const before = discordMessageId ? messageLoggedAt(logSessionId, discordMessageId) : undefined;
    return {
      logSessionId,
      loggedAt: before ?? addMessage({ sessionId: logSessionId, role: "user", content: text, discordMessageId, sideSession }),
    };
  } catch (err) {
    console.error(`[bot] Failed to log message for ${sessionThreadId ?? channelId}:`, err instanceof Error ? err.message : err);
    return { logSessionId };
  }
}
