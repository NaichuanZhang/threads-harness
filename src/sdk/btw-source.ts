// ---------------------------------------------------------------------------
// What a side question starts from, and what its agent is told
//
// The framing is part of the first message and not of the instructions: with other
// instructions than the original's, the whole conversation would be paid for again
// instead of being read from the cache.
// ---------------------------------------------------------------------------

import { getChannelConfig } from "../db/index.js";
import type { SideSession } from "../db/side-sessions.js";
import type { Place } from "./conversation-store.js";
import { agentOf, currentConversation, fits } from "./conversations.js";
import { destinationOf, plannedAgent } from "./destination.js";

/** A conversation to copy, and who goes on with the copy. */
export type SideSource = Pick<SideSession, "provider" | "server" | "model" | "instructionsHash" | "profile"> & { sdkSessionId: string };

/**
 * The conversation of a channel, thread or DM. Undefined when there is none, or when it
 * is about to go on with another agent: a side question must not go to the one that was
 * replaced.
 */
export function sourceHere({ channelId, parentId }: Place): SideSource | undefined {
  const current = currentConversation(getChannelConfig(channelId)?.settings);
  const planned = plannedAgent(channelId, parentId);
  const server = planned.server ?? false;
  if (!current || current.profile !== planned.profile || agentOf(current) !== planned.provider || (current.server ?? server) !== server) return undefined;

  const to = destinationOf(planned);
  const isChosen = planned.server !== undefined || (planned.pinned !== undefined && fits(current, to));
  return {
    sdkSessionId: current.sdkSessionId,
    provider: planned.provider.id,
    server: planned.server ?? null,
    // The one it runs on has it in the cache.
    model: (isChosen ? undefined : current.model) ?? to.model ?? null,
    instructionsHash: current.instructionsHash ?? null,
    profile: planned.profile ?? null,
  };
}

/** A side question whose own conversation another one can start from. */
export const sourceOf = ({ sdkSessionId, provider, server, model, instructionsHash, profile }: SideSession): SideSource | undefined =>
  sdkSessionId === null ? undefined : { sdkSessionId, provider, server, model, instructionsHash, profile };

/** The first message of a side question. `midTurn`: the original was at work when it was copied. */
export function frameSideQuestion(question: string, midTurn: boolean): string {
  return [
    "<side_question>",
    "The message below is a side question. You are a copy of this conversation, made only to answer it.",
    "- Answer it directly and briefly. Do not go on with the earlier work.",
    "- Look things up when that helps, but change nothing unless the question asks for it.",
    ...(midTurn
      ? ["- The original is still working. A tool call that looks interrupted here was not: it goes on there."]
      : []),
    "- What you write is posted as a reply to the question. The original conversation does not see the question or your answer.",
    "</side_question>",
    "",
    question,
  ].join("\n");
}
