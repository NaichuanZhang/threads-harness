// ---------------------------------------------------------------------------
// Who answers next in a channel, thread or DM
//
// The one place that turns settings into an agent, a model server and a model. In
// order: what the thread itself was set to (`/model set`, `/thread`, a `[model]`
// prefix), then the agent and server its conversation is with, then the channel's
// choice, then the bot-wide one. So a change for a channel or for everything counts
// for new threads, and never moves a conversation that is there: that would change
// who gets to read it.
// ---------------------------------------------------------------------------

import { getChannelConfig } from "../db/index.js";
import { mayUse } from "../shared/access.js";
import { claude } from "../providers/claude/index.js";
import { providerOf } from "../providers/registry.js";
import { USUAL_PERCENT } from "../providers/compact-at.js";
import type { AgentProvider } from "../providers/types.js";
import { profileAt } from "../shared/config.js";
import { getModelServer, hasOwnServer, resolveServerName, serverAgent, serverNamed, serverProblem } from "../shared/local-model.js";
import { modelWindow, resolveSessionModel, resolveSessionModelFor } from "../shared/models.js";
import { isAutoMode } from "../shared/model-router.js";
import type { Profile } from "../shared/profiles.js";
import { resolveThreadModel } from "../shared/thread-model.js";
import { agentOf, nextAgent, type Destination } from "./conversations.js";

export interface PlannedAgent {
  provider: AgentProvider;
  /** A model server instead of the provider's own connection. */
  server?: string;
  /** The model somebody chose for this thread or its channel. */
  pinned?: string;
  /** The profile of the place, which decides all of it. */
  profile?: string;
}

type Settings = Record<string, unknown> | undefined;

/**
 * `override` (a scheduled job's model, say) only counts where there is no
 * conversation yet: one job must not move a thread to another agent.
 */
export function plannedAgent(channelId: string, parentId?: string | null, override?: string): PlannedAgent {
  const profile = profileAt(channelId, parentId);
  if (profile) return { ...planFor(profile), profile: profile.name };
  return planFrom(
    getChannelConfig(channelId)?.settings,
    parentId ? getChannelConfig(parentId)?.settings : undefined,
    override,
  );
}

/** A profile says who answers. Nothing that was chosen in the place counts, nor for a job. */
export function planFor({ model }: Profile): PlannedAgent {
  const server = model && serverNamed(model);
  if (server) return { provider: serverAgent(server), server };
  return model ? { provider: providerOf(model), pinned: model } : { provider: claude, pinned: resolveSessionModelFor(claude, []) };
}

/** The same for settings that are not saved (yet): the thread's own, and those of its channel. */
export function planFrom(own: Settings, channel: Settings, override?: string): PlannedAgent {
  const having = nextAgent(own);

  const server =
    hasOwnServer(own) || having?.server === undefined ? resolveServerName(own, channel) : having.server || undefined;
  if (server) return { provider: serverAgent(server), server };

  // As written, even while that provider cannot run: it comes back, and so should
  // the conversation.
  const pinned = resolveThreadModel(own, undefined);
  if (pinned) return { provider: providerOf(pinned), pinned };

  const fromChannel = resolveThreadModel(undefined, channel);
  const provider = having ? agentOf(having) : providerOf(fromChannel ?? resolveSessionModel(override));
  return { provider, ...(fromChannel && providerOf(fromChannel) === provider ? { pinned: fromChannel } : {}) };
}

/** Who answers the next message in a channel. */
export function plannedProvider(channelId: string, parentId?: string | null, override?: string): AgentProvider {
  return plannedAgent(channelId, parentId, override).provider;
}

/** The provider this user's next message here would go to, if they may not use it. */
export function refusedProvider(
  userId: string,
  channelId: string,
  parentId?: string | null,
  override?: string,
): AgentProvider | undefined {
  const { provider, server } = plannedAgent(channelId, parentId, override);
  // Another model server is nobody's subscription.
  return server || mayUse(userId, provider) ? undefined : provider;
}

/** Is the model up to the router? It only knows Claude's. */
export function routerDecides({ provider, server, pinned }: PlannedAgent): boolean {
  return provider === claude && !server && !pinned && isAutoMode();
}

/** The same with the model and its window. `chosen` comes before the thread's own model: a job's, or the router's pick. */
export function destinationOf(planned: PlannedAgent, chosen?: string): Destination {
  const { provider, server, pinned, profile } = planned;
  const of = profile === undefined ? {} : { profile };
  if (server) {
    // One that cannot be used is reported when the session starts on it.
    if (serverProblem(server)) return { provider, server, ...of };
    const { model, contextTokens } = getModelServer(server);
    return { provider, server, model, window: contextTokens, ...of };
  }
  const model = resolveSessionModelFor(provider, [profile === undefined ? chosen : undefined, pinned]);
  // Not what an agent said while it ran, or it would depend on that who keeps a conversation.
  const window = modelWindow(model);
  return { provider, model, window, ...of, takesUpTo: provider.compaction.limit({ window }, USUAL_PERCENT) };
}
