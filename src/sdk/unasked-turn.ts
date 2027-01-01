// Work that no Discord message brings: a scheduled job's, or an app's.

import { sessionForTarget } from "../agent/sessions.js";
import { addMessage, getChannelConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { pinnedModel } from "../shared/thread-model.js";
import type { SdkChannelTarget } from "./channel-target.js";
import { submitToSdkSession, type SdkIncomingMessage } from "./session.js";

const log = createLogger("sdk");

export type Target = SdkChannelTarget & { isThread?: () => boolean; isDMBased?: () => boolean; recipientId?: string | null };

interface Work extends Pick<SdkIncomingMessage, "text" | "userId" | "userName" | "channelName" | "scheduled" | "isFromApp"> {
  /** Its own model. Otherwise the one pinned to the thread, or the usual one. */
  model?: string;
}

/**
 * Undefined when there is no session row to be had: the work has to be done, logged or
 * not. A job's own text is not kept, only what its agent says.
 */
function logRow(target: Target, { text, userId, userName, isFromApp }: Work): Pick<SdkIncomingMessage, "logSessionId" | "loggedAt"> {
  try {
    const logSessionId = sessionForTarget(target, userId || userName).id; // without an operator in the config there is no user
    if (!isFromApp) return { logSessionId };
    // The history tools take every such row for a person's, so it says whose it is.
    return { logSessionId, loggedAt: addMessage({ sessionId: logSessionId, role: "user", content: `[${userName}]: ${text}` }) };
  } catch (err) {
    log.error("Cannot keep what is said here", err, { channelId: target.id, from: userName });
    return {};
  }
}

/** Hand it to the session of this thread or DM. It joins a running turn, or starts one. */
export function submitUnasked(target: Target, { model, ...work }: Work): void {
  submitToSdkSession(target, {
    ...work,
    ...logRow(target, work),
    // Without the pin, a thread that this wakes first would start on the usual model
    // and stay on it.
    modelOverride:
      model ??
      pinnedModel(
        getChannelConfig(target.id)?.settings,
        target.parentId ? getChannelConfig(target.parentId)?.settings : undefined,
      ),
  });
}
