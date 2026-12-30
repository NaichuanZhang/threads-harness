// ---------------------------------------------------------------------------
// A thread's conversations, in the database
//
// conversations.ts has the rules, this applies them to the settings row: which
// conversation the next agent goes on with, and what is kept about it. The parent
// channel is stored along, because that is how a reset in the channel finds a thread
// whose session is no longer running.
// ---------------------------------------------------------------------------

import { getChannelConfig, getDb, setChannelConfig } from "../db/index.js";
import type { AgentProvider } from "../providers/types.js";
import {
  agentOf,
  beginAnew,
  beginLate,
  behindSince,
  caughtUp,
  conversationFor,
  currentConversation,
  dropConversations,
  hasConversation,
  hasProfile,
  lose,
  putAside,
  settled,
  takeUp,
  withSpent,
  withTurn,
  type Conversation,
  type Destination,
} from "./conversations.js";

type Settings = Record<string, unknown>;

export interface Place {
  channelId: string;
  parentId?: string | null;
}

function update({ channelId, parentId }: Place, change: (settings: Settings | undefined) => Settings): void {
  const settings = change(getChannelConfig(channelId)?.settings);
  setChannelConfig(channelId, { settings, ...(parentId ? { parentId } : {}) });
}

/** The id of the conversation a channel is having. */
export function loadSdkSessionId(channelId: string): string | undefined {
  return currentConversation(getChannelConfig(channelId)?.settings)?.sdkSessionId;
}

/** Whose conversation a channel is having. Undefined when there is none. */
export function storedProvider(channelId: string): AgentProvider | undefined {
  const current = currentConversation(getChannelConfig(channelId)?.settings);
  return current && agentOf(current);
}

/** The model server the conversation of a channel is on. Undefined: on none, or that was not kept yet. */
export function storedServer(channelId: string): string | undefined {
  return currentConversation(getChannelConfig(channelId)?.settings)?.server || undefined;
}

export interface Opened {
  /** The conversation to go on with. Absent: the agent starts a new one. */
  resume?: Conversation;
  /** What it has not seen begins here (ms). Absent: it has seen everything. */
  behindSince?: number;
  /** The thread goes on with another conversation than the last one it had. */
  moved: boolean;
}

/** Whether a conversation anywhere was held under a profile. */
export const hadProfiles = (): boolean => getDb().prepare(`SELECT 1 FROM channel_configs WHERE settings LIKE '%"profile":%' LIMIT 1`).get() !== undefined;

/**
 * Settle which conversation the next agent goes on with, and make it the current one.
 * The one before is put aside: it has not seen what was said from `since` on.
 */
export function openConversation(place: Place, to: Destination, since: number): Opened {
  const settings = getChannelConfig(place.channelId)?.settings;
  const current = currentConversation(settings);
  const next = conversationFor(settings, to);
  // Between two profiles nothing is handed over: what one was told is not for the other.
  const isAlike = hasProfile(settings, to.profile);
  const behind = () => {
    if (!isAlike) update(place, (before) => beginAnew(before, since));
    return behindSince(getChannelConfig(place.channelId)?.settings);
  };

  if (next && next.sdkSessionId === current?.sdkSessionId) {
    update(place, settled);
    return { resume: next, behindSince: behind(), moved: false };
  }
  if (next) {
    update(place, (before) => takeUp(before, next, since));
    return { resume: next, behindSince: behind(), moved: true };
  }
  // The very first one here has missed nothing. One that was lost, or never started, has.
  if (!hasConversation(settings) && behindSince(settings) === undefined) return { moved: false };
  update(place, (before) => beginLate(putAside(before, since), { provider: to.provider.id, server: to.server ?? false }, to.profile));
  return { behindSince: behind(), moved: true };
}

/** Its agent has it open. Undefined instructions did not reach it: it still goes by the ones stored. */
export function keepConversation(
  place: Place,
  one: Pick<Conversation, "sdkSessionId" | "provider" | "server" | "model" | "instructionsHash" | "profile">,
): void {
  const { instructionsHash, ...others } = one;
  update(place, (before) => ({ ...before, ...others, ...(instructionsHash ? { instructionsHash } : {}) }));
}

/** It goes on with another model of the same agent. */
export function keepModel(place: Place, model: string | undefined): void {
  update(place, (before) => ({ ...before, model }));
}

/** A turn is over. After one that worked, the agent has been told what it missed. */
export function keepTurn(place: Place, turn: Parameters<typeof withTurn>[1] & { worked: boolean }): void {
  update(place, (before) => withTurn(turn.worked ? caughtUp(before) : before, turn));
}

/** A side question was asked here, which cost this much. */
export function keepSideCost(place: Place, usd: number): void {
  if (usd > 0) update(place, (before) => withSpent(before, usd));
}

/**
 * The agent does not have the current conversation any more. Kept, its id would be
 * asked for forever, and every turn in the thread would end on the same error.
 */
export function loseConversation(place: Place, server: string | undefined): void {
  update(place, (before) => lose(before, server ?? false));
}

/** Forget every conversation here, those put aside included. False when there was none. */
export function forgetConversations(channelId: string): boolean {
  const settings = getChannelConfig(channelId)?.settings;
  const had = hasConversation(settings);
  if (had || behindSince(settings) !== undefined) update({ channelId }, dropConversations);
  return had;
}
