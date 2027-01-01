// Which context an agent is in (shared/contexts.ts), and what follows from it.

import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { contextAt } from "../shared/config.js";
import { isInContext, type Context, type Spot } from "../shared/contexts.js";
import { SDK_WORKSPACE_DIR, sdkSessionDir } from "./session-dirs.js";

type Settings = Record<string, unknown>;

/**
 * On the row of a thread that came out of one in a context, as a fork or because its agent
 * opened it: that one. It stays when the conversation there is dropped or put aside.
 */
const KEPT_WITH = "keptWith";

function keptWith(settings: Settings | undefined): Spot | undefined {
  const { channelId, parentId, guildId } = (settings?.[KEPT_WITH] ?? {}) as Partial<Spot>;
  return typeof channelId === "string" ? { channelId, parentId, guildId } : undefined;
}

/** The settings of a thread that comes out of this one. */
export const settingsKeptWith = ({ channelId, parentId, guildId }: Spot): Settings =>
  contextOf({ channelId, parentId, guildId }) ? { [KEPT_WITH]: { channelId, parentId, guildId } satisfies Spot } : {};

/** What the config says about a thread itself counts first, then where it came from, then its channel and server. */
export function contextOf(spot: Spot): Context | undefined {
  const own = contextAt({ channelId: spot.channelId });
  if (own) return own;
  const origin = keptWith(getChannelConfig(spot.channelId)?.settings);
  const kept = origin && origin.channelId !== spot.channelId ? contextOf(origin) : undefined;
  return kept ?? contextAt(spot);
}

/**
 * This thread, and those that it came out of, as long as they are in the same context. What their agents
 * wrote down belongs to it too.
 */
export function cameFrom(spot: Spot): string[] {
  const name = contextOf(spot)?.name;
  const ids = [spot.channelId];
  for (let one = spot; ; ) {
    const origin = keptWith(getChannelConfig(one.channelId)?.settings);
    if (!origin || ids.includes(origin.channelId) || contextOf(origin)?.name !== name) return ids;
    ids.push(origin.channelId);
    one = origin;
  }
}

/** What an agent has to know of its context when it starts. When that changes, it has to start again. */
export const contextVersion = (spot: Spot): string => contextOf(spot)?.name ?? "";

/** An agent has opened this thread. One that was there before stays what it was. */
export function keepThread(threadId: string, parentId: string | undefined, opener: Spot): void {
  const settings = settingsKeptWith(opener);
  if (Object.keys(settings).length === 0 || getChannelConfig(threadId)) return;
  setChannelConfig(threadId, { guildId: opener.guildId ?? undefined, parentId, settings });
}

/** The folders above a session's own whose notes are for others too. */
export function foreignNotes({ parentId, guildId }: Omit<Spot, "channelId">, context: Context): string[] {
  const isShared = parentId && !isInContext(context, { channelId: parentId, guildId });
  return [SDK_WORKSPACE_DIR, ...(isShared ? [sdkSessionDir(parentId)] : [])];
}

/** For the programs that an agent runs: where they are, and the context to keep to. */
export const placeEnv = ({ channelId }: Pick<Spot, "channelId">, context: Context | undefined): Record<string, string> => ({
  TH_PLACE: `discord:${channelId}`,
  ...(context ? { TH_CONTEXT: context.name } : {}),
});
