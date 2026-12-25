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
import { claude } from "../providers/claude/index.js";
import { isPersonal } from "../providers/types.js";
import { activeSdkSessions } from "../sdk/index.js";
import { formatPlanUsage, latestPlanUsage } from "../sdk/plan-usage.js";
import { resolveTuning, type TuningKind, type TuningValue } from "../sdk/tuning.js";
import { getLocalModelConfig, resolveLocalModelFlag } from "../shared/local-model.js";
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

const TUNING_SOURCE: Record<TuningValue["source"], string> = {
  here: "set here",
  channel: "from the parent channel",
  everywhere: "set everywhere",
  default: "nothing set",
};

const CACHE_WORDS: Record<string, string> = { "5m": "5 minutes", "1h": "1 hour" };

/** What applies and why, for `/model show`, `/cache` and `/effort`. */
export function describeTuning(kind: TuningKind, now: TuningValue): { words: string; source: string } {
  const unset = now.value === undefined ? claude.tuningDefault(kind) : undefined;
  const value = now.value ?? unset?.value;
  return {
    words: value === undefined ? "the model's own default" : (CACHE_WORDS[value] ?? value),
    source: unset?.source ?? TUNING_SOURCE[now.source],
  };
}

export function routerTierSummary(): string {
  const m = getRouterModels();
  return `\`${shortModelName(m.coding)}\` for coding, \`${shortModelName(m.common)}\` for everything else`;
}

export interface StartModel {
  /** Undefined when the router decides from the message. */
  model?: string;
  source: string;
  local?: boolean;
}

/** The model a session started now would get, in the order `dispatchToSdkSession` applies. */
export function resolveStartModel(channelId: string, parentId?: string | null): StartModel {
  const own = getChannelConfig(channelId)?.settings;
  const parent = parentId ? getChannelConfig(parentId)?.settings : undefined;
  if (resolveLocalModelFlag(own, parent)) {
    return { model: getLocalModelConfig().model, source: "`/local` is on", local: true };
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

function formatCost(usd: unknown): string {
  if (typeof usd !== "number" || !(usd > 0)) return "nothing yet";
  return usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

/** Dollars where tokens are paid for. A plan has no price per conversation, only limits. */
function costText(channelId: string): string {
  if (!isPersonal(claude.auth())) {
    return `**${formatCost(getChannelConfig(channelId)?.settings?.sdkCostUsd)}**\nsince the start or the last \`/clear\``;
  }
  const usage = latestPlanUsage(claude.id);
  return usage ? `**${formatPlanUsage(usage)}**\nused by the whole account` : "**on your plan**\nusage shows after the next reply";
}

function tuningLine(kind: TuningKind, channelId: string, parentId?: string | null): string {
  const { words, source } = describeTuning(kind, resolveTuning(kind, channelId, parentId));
  return `**${words}**\n${source}`;
}

/** One conversation: a thread or a DM. */
export function buildConversationView(channelId: string, parentId?: string | null): EmbedBuilder {
  const next = resolveStartModel(channelId, parentId);
  const live = activeSdkSessions().find((s) => s.channelId === channelId);
  const nextText = next.model ? `\`${shortModelName(next.model)}\`` : routerTierSummary();

  let model: string;
  if (live?.model) {
    model = `${next.local ? "🏠" : modelFamilyEmoji(live.model)} \`${live.model}\`\nrunning now`;
    // With the router in charge there is no fixed model to differ from.
    if (next.model && shortModelName(next.model) !== shortModelName(live.model)) {
      model += `\nnext start: ${nextText} (${next.source})`;
    }
  } else {
    model = `${nextText}\n${live ? "starting" : "not running"} · ${next.source}`;
  }

  const localNote = "not used by local models";
  return new EmbedBuilder()
    .setTitle("🧠 This conversation")
    .setColor(BLUE)
    .addFields(
      { name: "Model", value: model, inline: false },
      { name: "Effort", value: next.local ? localNote : tuningLine("effort", channelId, parentId), inline: true },
      { name: "Cache time", value: next.local ? localNote : tuningLine("cache", channelId, parentId), inline: true },
      { name: "Cost", value: next.local ? "local, $0" : costText(channelId), inline: true },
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
    return `${line} (elsewhere: ${describeTuning(kind, resolveTuning(kind, "")).words})`;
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
          ? `${start.local ? "🏠" : modelFamilyEmoji(start.model)} \`${start.model}\`\n${start.source}${context}`
          : `**auto**: ${routerTierSummary()}\n${start.source}`,
        inline: false,
      },
      { name: "Effort", value: tuning("effort"), inline: true },
      { name: "Cache time", value: tuning("cache"), inline: true },
      { name: "Local model", value: start.local ? "**on** here" : "**off**", inline: true },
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
