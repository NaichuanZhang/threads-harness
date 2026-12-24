import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeEvents } from "../../src/providers/claude/events.js";
import type { AgentEvent } from "../../src/providers/types.js";
import type { SdkSession } from "../../src/sdk/session.js";

/** Hand a session a message as Claude's CLI would send it, without starting one. */
export function relayTo(session: SdkSession) {
  const { handle } = session as unknown as { handle(event: AgentEvent): void };
  return async (message: unknown): Promise<void> => {
    for (const event of claudeEvents(message as SDKMessage)) handle.call(session, event);
  };
}
