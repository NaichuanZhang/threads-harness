// Which context an agent is in (shared/contexts.ts), and which notes that leaves out.

import { getChannelConfig } from "../db/index.js";
import { contextAt } from "../shared/config.js";
import { isInContext, type Context } from "../shared/contexts.js";
import type { Place } from "./conversation-store.js";
import { readForkOrigin } from "./fork.js";
import { SDK_WORKSPACE_DIR, sdkSessionDir } from "./session-dirs.js";

/** A fork that the config does not name itself stays in the context of its original: it knows what was said there. */
export function contextOf({ channelId, parentId }: Place): Context | undefined {
  const own = contextAt(channelId);
  if (own) return own;
  const origin = readForkOrigin(getChannelConfig(channelId)?.settings);
  const copied = origin && origin.channelId !== channelId ? contextOf(origin) : undefined;
  return copied ?? contextAt(channelId, parentId);
}

/** The folders above a session's own whose notes are for others too. */
export function foreignNotes({ parentId }: Pick<Place, "parentId">, context: Context): string[] {
  const isShared = parentId && !isInContext(context, { id: parentId });
  return [SDK_WORKSPACE_DIR, ...(isShared ? [sdkSessionDir(parentId)] : [])];
}
