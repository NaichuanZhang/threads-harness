// ---------------------------------------------------------------------------
// How an agent is set up in a channel, thread or DM
//
// Shared by a place's own session (session.ts) and the side questions asked there
// (btw.ts). Both have to come out the same to the letter: a side question goes on
// with a copy of the conversation, and what the model is sent before the first
// difference is read from the cache instead of being paid for again.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { getChannelConfig, type ChannelConfig } from "../db/index.js";
import { keysForAgents } from "../keys/box.js";
import { createLogger } from "../logging/logger.js";
import type { AgentProvider, StartOptions, ToolServer } from "../providers/types.js";
import type { Role } from "../shared/access.js";
import { contextOfCategory, type Spot } from "../shared/contexts.js";
import { getAppConfig, keptByApps, unreadConfig } from "../shared/config.js";
import { currentEnv } from "../shared/current-env.js";
import { LOCAL_BRIDGE_TOOLS, type ModelServer } from "../shared/local-model.js";
import { findProfile, profileForAll, type Profile } from "../shared/profiles.js";
import { resolveMcpServers } from "../shared/mcp-servers.js";
import { modelWindows, resolveFallbackModel } from "../shared/models.js";
import { effortTaken } from "../shared/server-effort.js";
import { pluginsAt, type Ready } from "../plugins/service.js";
import { pluginServers, pluginSkills } from "../plugins/tools.js";
import { BRIDGE_MCP_SERVER_NAME, createBridgeMcpServer, type SdkBridgeOptions } from "./bridge.js";
import type { SdkChannelTarget } from "./channel-target.js";
import { contextOf, foreignNotes, placeEnv } from "./context.js";
import { hadProfiles, type Place } from "./conversation-store.js";
import { refusedProvider } from "./destination.js";
import { pickSdkEnv } from "./env.js";
import { readForkOrigin } from "./fork.js";
import { ProfileProblem, profileSetup } from "./profile-setup.js";
import { SDK_WORKSPACE_DIR, sdkSessionDir } from "./session-dirs.js";
import { buildSessionPrompt } from "./session-prompt.js";
import { connectMcpServers } from "./shared-mcp.js";
import { sessionTuning, type Effort, type SessionTuning } from "./tuning.js";
import type { WorkDir } from "./work-dir.js";

const log = createLogger("sdk");

/** Who answers, and where. */
export interface Seat extends Place {
  target: Pick<SdkChannelTarget, "guildId" | "recipientId"> & { isThread?: () => boolean; parent?: { parentId?: string | null } | null };
  provider: AgentProvider;
  /** The model server it runs on instead of the provider's own connection. */
  local?: ModelServer;
  model: string;
  /** The channel's project. Without one it works in the session's own folder. */
  work?: WorkDir;
}

/** What the tools need from the session they are called in. */
export interface ToolHooks extends Pick<SdkBridgeOptions, "isBusy" | "openEditable" | "submitChat" | "side" | "takesKeys" | "hasKey">, Required<Pick<SdkBridgeOptions, "getUserId">> {
  /** Whose words it is working on. Undefined when that is nobody, or more than one person. */
  getSpeaker?: () => { id: string; role: Role } | undefined;
}

export interface AgentSetup {
  /** Fingerprint of the instructions. */
  instructionsHash: string;
  options: Omit<StartOptions, "messages" | "abort" | "resume" | "newInstructions" | "scheduled">;
}

/** Where the agent works. */
export const seatDir = ({ channelId, parentId, work }: Place & Pick<Seat, "work">): string => work?.dir ?? sdkSessionDir(channelId, parentId);

/** The level that an agent is given there, when this one was chosen. Undefined: none, so it goes by its own. */
export function effortHere({ provider, local }: Pick<Seat, "provider" | "local">, effort: Effort | undefined): Effort | undefined {
  // A model server takes one only where its entry says which.
  if (local) return effort && effortTaken(local, effort);
  return provider.tuningDefault("effort") && effort;
}

/** The current `/cache`, `/effort` and limit of a conversation, without what this agent has no setting for. */
export function wantedTuning({ channelId, parentId, provider, local }: Place & Pick<Seat, "provider" | "local">): SessionTuning {
  const { cache, effort, compactAt } = sessionTuning(channelId, parentId);
  return {
    // A model server knows no cache time.
    ...(local ? {} : { cache: provider.tuningDefault("cache") && cache }),
    effort: effortHere({ provider, local }, effort),
    compactAt,
  };
}

/**
 * A setting of the place, its own row first and then the parent's. A session is keyed
 * to a thread, but `/config set-prompt` is usually typed in the channel above it.
 */
function placeSetting<T>({ channelId, parentId }: Place, read: (config: ChannelConfig | undefined) => T): T {
  const own = read(getChannelConfig(channelId));
  if (own !== undefined && own !== null && own !== "") return own;
  return parentId ? read(getChannelConfig(parentId)) : own;
}

/** The operator's own MCP servers, from `mcpServers` in data/config.json. */
function configuredTools(): Record<string, ToolServer> {
  const { servers, skipped } = resolveMcpServers(getAppConfig().mcpServers, currentEnv());
  for (const { server, variable } of skipped) {
    log.warn(`MCP server "${server}" skipped: ${variable} is not set`);
  }
  return connectMcpServers(servers);
}

/** The bot's own tools. */
function bridgeTools({ channelId, parentId, target, local }: Seat, hooks: ToolHooks, plugins: readonly Ready[]): ToolServer {
  return {
    type: "in-process",
    create: () =>
      createBridgeMcpServer({
        channelId,
        guildId: target.guildId,
        dmUserId: target.recipientId,
        parentId,
        // Looked up each time: an app can put a thread into a context, or a new one beside it, while this agent runs.
        get context() {
          return contextOf({ channelId, parentId, guildId: target.guildId });
        },
        server: local?.name,
        sessionDir: sdkSessionDir(channelId, parentId),
        mayRunIn: (id) => !refusedProvider(hooks.getUserId() ?? "", id, getChannelConfig(id)?.parentId),
        ...hooks,
        plugins: plugins.map(({ plugin }) => plugin),
        ...(local?.lean ? { onlyTools: LOCAL_BRIDGE_TOOLS } : {}),
      }),
  };
}

/** For a conversation that was copied here from another channel: that channel's folder. */
function leftChannel(settings: ChannelConfig["settings"] | undefined): Pick<StartOptions, "leftChannel"> {
  const origin = readForkOrigin(settings);
  return origin?.moved && origin.parentId ? { leftChannel: sdkSessionDir(origin.parentId) } : {};
}

/** Throws while the config cannot be read and there are or were profiles, or are contexts: then nobody knows which places are limited. */
export function needKnownProfiles(): void {
  const [app] = keptByApps().unread;
  if (app) throw new Error(`It cannot be read which places the app "${app}" keeps apart. Nobody gets an agent until it says so again, or you remove what it left: DELETE /places/${app} on the control socket`);
  const unread = unreadConfig();
  if (unread === "with limits" || (unread && hadProfiles())) {
    throw new Error("data/config.json has a mistake, and there are profiles or contexts. Nobody gets an agent until it can be read, see the log");
  }
}

/** A place has a profile or none. Where that cannot be told, nobody answers. */
function profileOf({ channelId, parentId, target }: Seat): Profile | undefined {
  needKnownProfiles();
  const config = getAppConfig();
  // The category of a channel, which Discord calls a channel too.
  const category = target.isThread?.() ? target.parent?.parentId : undefined;
  const tooWide = profileForAll(config, [target.guildId, category]);
  if (tooWide) throw new ProfileProblem(tooWide, "its places have a whole server or category. List the channels instead");
  const ofCategory = contextOfCategory(config, category);
  if (ofCategory) throw new Error(`The context "${ofCategory}" has a category. List its channels instead`);
  if (!parentId && target.isThread?.() && Object.keys({ ...config.profiles, ...config.contexts }).length > 0) throw new Error("Discord did not say which channel this thread is in");
  return findProfile(config, channelId, parentId);
}

export function setUpAgent(seat: Seat, hooks: ToolHooks): AgentSetup {
  const profile = profileOf(seat);
  return profile ? withProfile(profile, seat, hooks) : withoutLimits(seat, hooks);
}

const hashOf = (instructions: string): string => createHash("sha256").update(instructions).digest("base64url");

/** What every agent gets. */
function common(seat: Seat): Omit<AgentSetup["options"], "instructions" | "tools"> {
  const { provider, local, model } = seat;
  return {
    cwd: seatDir(seat),
    workspace: SDK_WORKSPACE_DIR,
    model,
    ...(local ? {} : { modelWindows: modelWindows(provider) }),
    fallbackModel: resolveFallbackModel(model, pickSdkEnv(process.env, "FALLBACK_MODEL"), undefined, process.env.ANTHROPIC_MODEL),
    tuning: wantedTuning(seat),
    local,
  };
}

function withProfile(profile: Profile, seat: Seat, hooks: ToolHooks): AgentSetup {
  // A question goes to the person whose words these are. With an app's, to everybody there.
  const setup = profileSetup(profile, seat, { ...hooks, getUserId: () => hooks.getSpeaker?.()?.id });
  return { instructionsHash: hashOf(setup.instructions), options: { ...common(seat), ...setup } };
}

function withoutLimits(seat: Seat, hooks: ToolHooks): AgentSetup {
  const { channelId, parentId, provider, local, work } = seat;
  const plugins = local?.lean ? [] : pluginsAt(seat);
  const spot: Spot = { channelId, parentId, guildId: seat.target.guildId };
  const context = contextOf(spot);
  const instructions = buildSessionPrompt({
    agent: provider.label,
    channelId,
    dir: sdkSessionDir(channelId, parentId),
    work,
    sharesWith: context,
    notesNotFor: context && foreignNotes(spot, context),
    channelPrompt: placeSetting(seat, (config) => config?.systemPrompt),
    pluginSkills: pluginSkills(plugins),
    settings: getChannelConfig(channelId)?.settings,
    local,
  });
  return {
    instructionsHash: hashOf(instructions),
    options: {
      ...common(seat),
      ...leftChannel(getChannelConfig(channelId)?.settings),
      env: placeEnv(spot, context),
      keys: keysForAgents(),
      ...(context ? { foreignNotes: foreignNotes(spot, context) } : {}),
      instructions,
      tools: {
        [BRIDGE_MCP_SERVER_NAME]: bridgeTools(seat, hooks, plugins),
        ...(local?.lean ? {} : configuredTools()),
        ...pluginServers(plugins, seat, hooks),
      },
    },
  };
}
