// ---------------------------------------------------------------------------
// `/model show`: what this conversation runs on, or what new ones start with.
//
// Inside a thread or a DM (one conversation) it answers for that conversation:
// model, effort, cache time and cost so far. In a channel it lists the defaults
// a new thread there would get. Read-only; every value comes from the same
// resolver the session itself uses, so the two cannot disagree.
// ---------------------------------------------------------------------------

import { EmbedBuilder } from "discord.js";
import { getChannelConfig } from "../db/index.js";
import { activeSdkSessions } from "../sdk/index.js";
import { defaultCacheTtl, resolveTuning, type TuningKind, type TuningValue } from "../sdk/tuning.js";
import { LOCAL_SERVER, findModelServer, resolveServerName, serverCost } from "../shared/local-model.js";
import {
  describeModelResolution,
  isModelOffered,
  selectableModelIds,
  type listModels,
} from "../shared/models.js";
import {
  describeSdkPinOverride,
  getEffectiveSdkModelPin,
  getRouterBias,
  getRouterModels,
  getSdkModelPin,
  isAutoMode,
  modelFamilyEmoji,
  shortModelName,
} from "../shared/model-router.js";
import { THREAD_MODEL_SETTING, resolveThreadModel } from "../shared/thread-model.js";

type ModelList = Awaited<ReturnType<typeof listModels>>;

const BLUE = 0x5865f2;
const YELLOW = 0xfee75c;

export function describeSource(source: string): string {
  switch (source) {
    case "override":
      return "Per-job override";
    case "config":
      return "Set with `/model set`";
    case "env":
      return "`ANTHROPIC_MODEL` env";
    default:
      return "Built-in default";
  }
}

export function tuningWords(kind: TuningKind, value: string | undefined): string {
  if (kind === "effort") return value ?? "the model's own default";
  return (value ?? defaultCacheTtl()) === "1h" ? "1 hour" : "5 minutes";
}

export const TUNING_SOURCE: Record<TuningValue["source"], string> = {
  here: "set here",
  channel: "from the parent channel",
  everywhere: "set everywhere",
  default: "nothing set",
};

export function routerTierSummary(): string {
  const m = getRouterModels();
  return `\`${shortModelName(m.coding)}\` for coding, \`${shortModelName(m.common)}\` for everything else`;
}

export interface StartModel {
  /** Undefined when the router decides from the message. */
  model?: string;
  source: string;
  /** Name of the model server, when it is not the cloud. */
  server?: string;
}

/** The model a session started now would get, in the order `dispatchToSdkSession` applies. */
export function resolveStartModel(channelId: string, parentId?: string | null): StartModel {
  const own = getChannelConfig(channelId)?.settings;
  const parent = parentId ? getChannelConfig(parentId)?.settings : undefined;
  const server = resolveServerName(own, parent);
  if (server) {
    const model = findModelServer(server)?.model;
    if (!model) return { model: server, source: "⚠️ model server not available, check `modelServers`", server };
    return { model, source: server === LOCAL_SERVER ? "`/local` is on" : `on \`${server}\``, server };
  }
  const pinned = resolveThreadModel(own, parent);
  if (pinned) {
    return { model: pinned, source: own?.[THREAD_MODEL_SETTING] ? "pinned here" : "from the parent channel" };
  }
  if (isAutoMode()) return { source: "picked by the router" };
  const resolution = describeModelResolution();
  const envPin = resolution.saved ? undefined : getEffectiveSdkModelPin();
  if (envPin) return { model: envPin, source: "`SDK_ANTHROPIC_MODEL` env" };
  return { model: resolution.model, source: describeSource(resolution.source) };
}

/** A server's own emoji, or a warning when it cannot be used. */
function serverEmoji(name: string): string {
  return findModelServer(name)?.emoji ?? "⚠️";
}

function formatCost(usd: unknown): string {
  if (typeof usd !== "number" || !(usd > 0)) return "nothing yet";
  return usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

function tuningLine(kind: TuningKind, channelId: string, parentId?: string | null): string {
  const now = resolveTuning(kind, channelId, parentId);
  const fromEnv = kind === "cache" && now.source === "default" && defaultCacheTtl() === "1h";
  return `**${tuningWords(kind, now.value)}**\n${fromEnv ? "`ENABLE_PROMPT_CACHING_1H` env" : TUNING_SOURCE[now.source]}`;
}

/** One conversation: a thread or a DM. */
export function buildConversationView(channelId: string, parentId?: string | null): EmbedBuilder {
  const next = resolveStartModel(channelId, parentId);
  const live = activeSdkSessions().find((s) => s.channelId === channelId);
  const nextText = next.model ? `\`${shortModelName(next.model)}\`` : routerTierSummary();

  let model: string;
  if (live?.model) {
    model = `${next.server ? serverEmoji(next.server) : modelFamilyEmoji(live.model)} \`${live.model}\`\nrunning now`;
    // With the router in charge there is no fixed model to differ from.
    if (next.model && shortModelName(next.model) !== shortModelName(live.model)) {
      model += `\nnext start: ${nextText} (${next.source})`;
    }
  } else {
    model = `${nextText}\n${live ? "starting" : "not running"} · ${next.source}`;
  }

  const localNote = `not used by ${next.server} models`;
  const cost = getChannelConfig(channelId)?.settings?.sdkCostUsd;
  return new EmbedBuilder()
    .setTitle("🧠 This conversation")
    .setColor(BLUE)
    .addFields(
      { name: "Model", value: model, inline: false },
      { name: "Effort", value: next.server ? localNote : tuningLine("effort", channelId, parentId), inline: true },
      { name: "Cache time", value: next.server ? localNote : tuningLine("cache", channelId, parentId), inline: true },
      {
        name: "Cost",
        value: next.server ? serverCost(next.server) : `**${formatCost(cost)}**\nsince the start or the last \`/clear\``,
        inline: true,
      },
    )
    .setFooter({ text: "Change with /effort, /cache, /local · run /model show in a channel for the defaults" });
}

/** A channel: what a new thread here starts with. */
export function buildDefaultsView(channelId: string, list: ModelList): EmbedBuilder {
  const start = resolveStartModel(channelId);
  const resolution = describeModelResolution();
  const envPin = getEffectiveSdkModelPin();
  const envUnknown =
    resolution.env !== undefined &&
    list.source !== "fallback" &&
    !isModelOffered(resolution.env, list.models.map((m) => m.id));

  const warnings: string[] = [];
  if (resolution.healed) {
    warnings.push(`⚠️ The configured model is not offered by this endpoint, so \`${resolution.model}\` is used instead.`);
  }
  if (envUnknown) warnings.push(`⚠️ \`ANTHROPIC_MODEL\` is \`${resolution.env}\`, which this endpoint does not offer.`);
  const pinNote = describeSdkPinOverride(envPin, resolution.saved);
  if (pinNote) warnings.push(pinNote);
  if (list.source === "fallback") warnings.push("⚠️ The model list could not be read; using the built-in one.");

  const tuning = (kind: TuningKind): string => {
    const line = tuningLine(kind, channelId);
    if (resolveTuning(kind, channelId).source !== "here") return line;
    return `${line} (elsewhere: ${tuningWords(kind, resolveTuning(kind, "").value)})`;
  };

  const info = list.models.find((m) => m.id === start.model);
  const context = info?.maxInputTokens ? `\n${info.maxInputTokens.toLocaleString("en-US")} tokens of context` : "";
  // A cron job without its own model never routes, but does follow the env pin.
  const cronModel = resolution.saved ?? getSdkModelPin() ?? resolution.model;

  const embed = new EmbedBuilder()
    .setTitle("🧠 Defaults for new threads here")
    .setColor(warnings.length > 0 ? YELLOW : BLUE)
    .addFields(
      {
        name: "Model",
        value: start.model
          ? `${start.server ? serverEmoji(start.server) : modelFamilyEmoji(start.model)} \`${start.model}\`\n${start.source}${context}`
          : `**auto**: ${routerTierSummary()}\n${start.source}`,
        inline: false,
      },
      { name: "Effort", value: tuning("effort"), inline: true },
      { name: "Cache time", value: tuning("cache"), inline: true },
      { name: "Local model", value: start.server ? `**${start.server === LOCAL_SERVER ? "on" : start.server}** here` : "**off**", inline: true },
      {
        name: "Router",
        value: isAutoMode()
          ? `**on** · bias: ${getRouterBias()} · unclear messages judged by \`${shortModelName(getRouterModels().judge)}\``
          : "**off** · `/model set name:auto` turns it on",
        inline: false,
      },
      { name: "Cron jobs", value: `\`${cronModel}\` unless the job sets its own`, inline: false },
      { name: "Available", value: `${selectableModelIds(list).length} models`, inline: false },
    )
    .setFooter({ text: "Change with /model set, /effort, /cache, /local · run /model show in a thread for that thread" });
  if (warnings.length > 0) embed.setDescription(warnings.join("\n"));
  return embed;
}
