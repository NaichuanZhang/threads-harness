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
import { isAgentsChoice, providerOf } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import { activeSdkSessions, plannedProvider } from "../sdk/index.js";
import { formatPlanUsage, latestPlanUsage } from "../sdk/plan-usage.js";
import { resolveTuning, type TuningKind, type TuningValue } from "../sdk/tuning.js";
import { LOCAL_SERVER, getModelServer, resolveServerName, serverCost, serverProblem } from "../shared/local-model.js";
import {
  describeModelResolution,
  isModelOffered,
  resolveSessionModel,
  resolveSessionModelFor,
  selectableModelIds,
  sessionPinFor,
  type listModels,
} from "../shared/models.js";
import {
  describeSdkPinOverride,
  getEffectiveSdkModelPin,
  getRouterBias,
  getRouterModels,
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

/** What applies and why, for `/model show`, `/cache` and `/effort`. Undefined when the agent has no such setting. */
export function describeTuning(
  kind: TuningKind,
  now: TuningValue,
  provider: AgentProvider,
  scheduled = false,
): { words: string; source: string } | undefined {
  const usual = provider.tuningDefault(kind, scheduled);
  if (!usual) return undefined;
  const unset = now.value === undefined ? usual : undefined;
  const value = now.value ?? unset?.value;
  return {
    words: value === undefined ? "the model's own default" : (CACHE_WORDS[value] ?? value),
    source: unset?.source ?? TUNING_SOURCE[now.source],
  };
}

/** Does a session run here that a scheduled job started? */
export function runsScheduledJob(channelId: string): boolean {
  return activeSdkSessions().some((live) => live.channelId === channelId && live.scheduled);
}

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
    const problem = serverProblem(server);
    if (problem) return { model: server, source: `⚠️ ${problem}`, server };
    return {
      model: getModelServer(server).model,
      source: server === LOCAL_SERVER ? "on the local model" : `on \`${server}\``,
      server,
    };
  }
  const pinned = resolveThreadModel(own, parent);
  if (pinned) {
    return { model: pinned, source: own?.[THREAD_MODEL_SETTING] ? "pinned here" : "from the parent channel" };
  }
  const provider = plannedProvider(channelId, parentId);
  // The router only knows Claude's models.
  if (isAutoMode() && provider === claude) return { source: "picked by the router" };
  const model = resolveSessionModelFor(provider, []);
  if (sessionPinFor(provider)) return { model, source: "`SDK_ANTHROPIC_MODEL` env" };
  if (providerOf(resolveSessionModel()) !== provider) return { model, source: `this conversation is with ${provider.label}` };
  return { model, source: describeSource(describeModelResolution().source) };
}

function modelEmoji(model: string, server: string | undefined): string {
  if (!server) return modelFamilyEmoji(model);
  return serverProblem(server) ? "⚠️" : getModelServer(server).emoji;
}

function formatCost(usd: unknown): string {
  if (typeof usd !== "number" || !(usd > 0)) return "nothing yet";
  return usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

/** Dollars where tokens are, or may be, paid for. A plan has no price per conversation, only limits. */
function costText(channelId: string, provider: AgentProvider): string {
  if (provider.auth() !== "plan") {
    if (!provider.reportsCost) return `${provider.label} does not report it`;
    return `**${formatCost(getChannelConfig(channelId)?.settings?.sdkCostUsd)}**\nsince the start or the last \`/clear\``;
  }
  const usage = latestPlanUsage(provider.id);
  return usage ? `**${formatPlanUsage(usage)}**\nused by the whole account` : "**on your plan**\nusage shows after the next reply";
}

function tuningLine(kind: TuningKind, channelId: string, parentId?: string | null): string {
  const provider = plannedProvider(channelId, parentId);
  const now = describeTuning(kind, resolveTuning(kind, channelId, parentId), provider, runsScheduledJob(channelId));
  return now ? `**${now.words}**\n${now.source}` : `not used by ${provider.label}`;
}

/** Would a restart change the model? `codex/default` can be any of Codex's. */
function isSameModel(running: string, next: string): boolean {
  if (isAgentsChoice(next)) return providerOf(running) === providerOf(next);
  return shortModelName(running) === shortModelName(next);
}

/** One conversation: a thread or a DM. */
export function buildConversationView(channelId: string, parentId?: string | null): EmbedBuilder {
  const next = resolveStartModel(channelId, parentId);
  const live = activeSdkSessions().find((s) => s.channelId === channelId);
  const nextText = next.model ? `\`${shortModelName(next.model)}\`` : routerTierSummary();

  let model: string;
  if (live?.model) {
    model = `${modelEmoji(live.model, next.server)} \`${live.model}\`\nrunning now`;
    // With the router in charge there is no fixed model to differ from.
    if (next.model && !isSameModel(live.model, next.model)) {
      model += `\nnext start: ${nextText} (${next.source})`;
    }
  } else {
    model = `${nextText}\n${live ? "starting" : "not running"} · ${next.source}`;
  }

  const serverNote = next.server && `not used by ${next.server} models`;
  return new EmbedBuilder()
    .setTitle("🧠 This conversation")
    .setColor(BLUE)
    .addFields(
      { name: "Model", value: model, inline: false },
      { name: "Effort", value: serverNote ?? tuningLine("effort", channelId, parentId), inline: true },
      { name: "Cache time", value: serverNote ?? tuningLine("cache", channelId, parentId), inline: true },
      {
        name: "Cost",
        value: next.server ? serverCost(next.server) : costText(channelId, plannedProvider(channelId, parentId)),
        inline: true,
      },
    )
    .setFooter({ text: "Change with /effort, /cache · run /model show in a channel for the defaults" });
}

/** A channel: what a new thread here starts with. */
export function buildDefaultsView(channelId: string, list: ModelList): EmbedBuilder {
  const start = resolveStartModel(channelId);
  const resolution = describeModelResolution();
  // A cron job without its own model never routes, but does follow the env pin.
  const cronModel = resolveSessionModelFor(providerOf(resolveSessionModel()), []);
  const envPin = getEffectiveSdkModelPin();
  const envUnknown =
    resolution.env !== undefined &&
    list.source !== "fallback" &&
    !isModelOffered(resolution.env, list.models.map((m) => m.id));

  const warnings: string[] = [];
  if (resolution.healed) {
    warnings.push(`⚠️ The configured model is not offered by this endpoint, so \`${cronModel}\` is used instead.`);
  }
  if (envUnknown) warnings.push(`⚠️ \`ANTHROPIC_MODEL\` is \`${resolution.env}\`, which this endpoint does not offer.`);
  const pinNote = describeSdkPinOverride(envPin, resolution.saved);
  if (pinNote) warnings.push(pinNote);
  if (list.source === "fallback") warnings.push("⚠️ The model list could not be read; using the built-in one.");

  const tuning = (kind: TuningKind): string => {
    const line = tuningLine(kind, channelId);
    if (resolveTuning(kind, channelId).source !== "here") return line;
    const elsewhere = describeTuning(kind, resolveTuning(kind, ""), plannedProvider(channelId));
    return elsewhere ? `${line} (elsewhere: ${elsewhere.words})` : line;
  };

  const info = list.models.find((m) => m.id === start.model);
  const context = info?.maxInputTokens ? `\n${info.maxInputTokens.toLocaleString("en-US")} tokens of context` : "";

  const embed = new EmbedBuilder()
    .setTitle("🧠 Defaults for new threads here")
    .setColor(warnings.length > 0 ? YELLOW : BLUE)
    .addFields(
      {
        name: "Model",
        value: start.model
          ? `${modelEmoji(start.model, start.server)} \`${start.model}\`\n${start.source}${context}`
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
    .setFooter({ text: "Change with /model set, /effort, /cache · run /model show in a thread for that thread" });
  if (warnings.length > 0) embed.setDescription(warnings.join("\n"));
  return embed;
}
