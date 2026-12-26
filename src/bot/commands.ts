import {
  type Interaction,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type ApplicationCommandData,
  type AutocompleteInteraction,
  ApplicationCommandOptionType,
  AttachmentBuilder,
  EmbedBuilder,
  ChannelType,
} from "discord.js";
import {
  applyThreadModelChoice,
  describeThreadModelChoice,
  resolveThreadModelChoice,
} from "../shared/thread-model.js";
import { dispatchToSdkSession, generateThreadName, registerBotThread } from "./messages.js";
import { markThreadForTitle } from "../shared/thread-title.js";
import { formatAttachmentBlock, saveSdkAttachments } from "../sdk/attachments.js";
import { PROVIDERS, setUpProviders } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import { sdkSessionDir, sdkSessionInboxDir } from "../sdk/session-dirs.js";
import type { SdkChannelTarget } from "../sdk/session.js";
import {
  LOCAL_MODEL_SETTING,
  LOCAL_SERVER,
  getModelServer,
  hasOwnServer,
  listModelServers,
  resolveServerName,
  serverHost,
  serverNotModelNote,
  serverProblem,
  serverSetting,
  type ModelServer,
} from "../shared/local-model.js";
import { clearSession, resolveSession } from "../agent/sessions.js";
import {
  buildConversationView,
  buildDefaultsView,
  describeSource,
  describeTuning,
  routerTierSummary,
} from "./model-show.js";
import { buildSkillListPages } from "./skills-list.js";
import { getChannelConfig, setChannelConfig, getDb } from "../db/index.js";
import { getSoul, setSoul } from "../soul/soul.js";
import { getRecentLogs } from "../logging/queries.js";
import { formatLogs } from "./logs-list.js";
import { triggerRestart } from "../restart.js";
import { isMentionOnlyGuild, isUserAllowed, mayScheduleJobs, refusalNote, whyRefused } from "../shared/access.js";
import { guestButtonThread, handleGuestButton } from "../guest/buttons.js";
import {
  activeSdkChannelIds,
  applySdkTuning,
  interruptSdkSession,
  activeSdkSessionCount,
  activeSdkSessions,
  forkSettings,
  interruptSdkSessionsUnder,
  isSdkSessionBusy,
  loadSdkSessionId,
  plannedProvider,
  refusedProvider,
  seedForkNotes,
  type ForkOrigin,
  resetSdkSessionScope,
  stopAllSdkSessions,
  sdkSessionChannelIdsUnder,
  stopSdkSessionsUnder,
  storedProvider,
} from "../sdk/index.js";
import { TUNING, resolveTuning, setTuning, type TuningKind, type TuningValue } from "../sdk/tuning.js";
import { DEFAULT_PROGRESS_MODE, PROGRESS_MODES, getProgressMode } from "../sdk/activity.js";
import type { ProgressMode } from "../sdk/activity.js";
import {
  parseQuestionCustomId,
  resolveQuestionByIndex,
  getLiveQuestionOptions,
} from "../agent/questions.js";
import {
  AUTOCOMPLETE_LIMIT,
  isModelOffered,
  cleanModelName,
  clearSelectedModel,
  describeModelResolution,
  getCachedSelectableModelIds,
  knownModelIds,
  getSelectedModel,
  listModels,
  rankModelIds,
  resolveModel,
  selectableModelIds,
  setSelectedModel,
  warmModelCache,
} from "../shared/models.js";
import {
  AUTO_MODEL_VALUE,
  describeSdkPinOverride,
  enableAutoMode,
  getEffectiveSdkModelPin,
  getSdkModelPin,
  getRouterModels,
  isAutoMode,
  isModelRouterEnabled,
  modelFamilyEmoji,
  setModelRouterEnabled,
  shortModelName,
} from "../shared/model-router.js";
import type { SkillService } from "../skills/service.js";
import type { CronService } from "../cron/service.js";
import type { CronJob, CronSchedule, CronPayload, CronDelivery } from "../cron/types.js";
import { handleSubagentInteraction, isSubagentCustomId } from "./subagent-interactions.js";
import { handleBrowserInteraction, isBrowserCustomId } from "./browser-interactions.js";

// ---------------------------------------------------------------------------
// Service references (set from index.ts after init)
// ---------------------------------------------------------------------------

let skillService: SkillService | null = null;
let cronService: CronService | null = null;

export function setCommandsSkillService(service: SkillService): void {
  skillService = service;
}

export function setCommandsCronService(service: CronService): void {
  cronService = service;
}

// ---------------------------------------------------------------------------
// Boot timestamp for uptime calculation
// ---------------------------------------------------------------------------

const bootTime = Date.now();

// ---------------------------------------------------------------------------
// Slash command definitions
// ---------------------------------------------------------------------------

export const slashCommands: ApplicationCommandData[] = [
  {
    name: "ping",
    description: "Show bot health status, latency, and uptime",
  },
  {
    name: "config",
    description: "Show or edit channel configuration",
    options: [
      {
        name: "show",
        description: "Display current channel configuration",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "set-prompt",
        description: "Set the system prompt for this channel",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "prompt",
            description: "The system prompt text",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "clear-prompt",
        description: "Remove this channel's system prompt",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "toggle",
        description: "Enable or disable the bot in this channel",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "answer-all",
        description: "Answer every message in this channel, not only mentions",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "enabled",
            description: "True: no mention needed. False: only when mentioned",
            type: ApplicationCommandOptionType.Boolean,
            required: true,
          },
        ],
      },
    ],
  },
  {
    name: "clear",
    description: "Clear the current session context",
  },
  {
    name: "stop",
    description: "Stop this thread's/channel's active session(s)",
  },
  {
    name: "stopall",
    description: "Stop ALL active sessions across the whole bot",
  },
  {
    name: "interrupt",
    description: "Stop this channel's current turn, keep its context",
  },
  {
    name: "soul",
    description: "Show the bot's personality, or replace it with a file",
    options: [
      {
        name: "file",
        description: "A Markdown or text file to use as the new personality",
        type: ApplicationCommandOptionType.Attachment,
        required: false,
      },
    ],
  },
  {
    name: "logs",
    description: "Show recent errors",
    options: [
      {
        name: "hours",
        description: "How far back to look (default: 24)",
        type: ApplicationCommandOptionType.Integer,
        required: false,
        min_value: 1,
        max_value: 720,
      },
      {
        name: "all",
        description: "Include warnings and routine events",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
    ],
  },
  {
    name: "model",
    description: "Show what this place runs on, or set the bot-wide model",
    options: [
      {
        name: "show",
        description: "In a thread: its model, effort, cost and cache time. In a channel: the defaults",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "set",
        description: "Set the model for every conversation and cron job that has no model of its own",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "A model, `auto` (the router picks per thread) or `default` (nothing pinned, router off)",
            type: ApplicationCommandOptionType.String,
            required: true,
            autocomplete: true,
          },
        ],
      },
    ],
  },
  {
    name: "restart",
    description: "Restart the bot process",
  },
  {
    name: "progress",
    description: "How tool activity is shown in this channel: concise (default), verbose, or off",
    options: [
      {
        name: "mode",
        description: "concise = one live status line, verbose = every tool call, off = replies only",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "concise", value: "concise" },
          { name: "verbose", value: "verbose" },
          { name: "off", value: "off" },
          { name: "default", value: "default" },
        ],
      },
    ],
  },
  {
    name: "cache",
    description: "How long a conversation stays cached between messages: 5 minutes or 1 hour",
    options: [
      {
        name: "time",
        description: "1h suits conversations with pauses, 5m suits steady work (empty = show current)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "5 minutes", value: "5m" },
          { name: "1 hour", value: "1h" },
          { name: "default", value: "default" },
        ],
      },
      {
        name: "where",
        description: "here (default) = this thread, or this channel and its threads; everywhere = all of them",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "here", value: "here" },
          { name: "everywhere", value: "everywhere" },
        ],
      },
    ],
  },
  {
    name: "effort",
    description: "How hard the model thinks: low, medium, high, xhigh or max",
    options: [
      {
        name: "level",
        description: "Lower is faster and cheaper, higher is more thorough (empty = show current)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [...TUNING.effort.values, "default"].map((value) => ({ name: value, value })),
      },
      {
        name: "where",
        description: "here (default) = this thread, or this channel and its threads; everywhere = all of them",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "here", value: "here" },
          { name: "everywhere", value: "everywhere" },
        ],
      },
    ],
  },
  {
    name: "thread",
    description: "Start a new thread on a chosen model (local, auto, or a specific model)",
    options: [
      {
        name: "prompt",
        description: "Your first message",
        type: ApplicationCommandOptionType.String,
        required: true,
        max_length: 4000,
      },
      {
        name: "model",
        description: "local, auto, a server from your config, or a model (opus, sonnet, an exact id…)",
        type: ApplicationCommandOptionType.String,
        required: false,
        autocomplete: true,
      },
      {
        name: "file",
        description: "Optional attachment for the first message",
        type: ApplicationCommandOptionType.Attachment,
        required: false,
      },
    ],
  },
  {
    name: "fork",
    description: "Copy this thread's conversation into a new thread and carry on there",
    options: [
      {
        name: "prompt",
        description: "First message in the new thread (optional)",
        type: ApplicationCommandOptionType.String,
        required: false,
        max_length: 4000,
      },
    ],
  },
  {
    name: "local",
    description: "Run this thread/channel on the local model, or another model server, instead of the cloud",
    options: [
      {
        name: "mode",
        description: "on, off, or status (default)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "on", value: "on" },
          { name: "off", value: "off" },
          { name: "status", value: "status" },
        ],
      },
      {
        name: "server",
        description: "Which server to turn on (default: local)",
        type: ApplicationCommandOptionType.String,
        required: false,
        autocomplete: true,
      },
    ],
  },
  {
    name: "skills",
    description: "Manage bot skills",
    options: [
      {
        name: "list",
        description: "List installed skills",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "add-github",
        description: "Install a skill from a GitHub repository",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "url",
            description: "GitHub repository URL",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "name",
            description: "Override skill name",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
        ],
      },
      {
        name: "add-file",
        description: "Install a skill from an uploaded SKILL.md file",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "file",
            description: "SKILL.md file to upload",
            type: ApplicationCommandOptionType.Attachment,
            required: true,
          },
          {
            name: "name",
            description: "Override skill name",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
        ],
      },
      {
        name: "remove",
        description: "Remove an installed skill",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Name of the skill to remove",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "enable",
        description: "Use a disabled skill again",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: "name", description: "Name of the skill", type: ApplicationCommandOptionType.String, required: true },
        ],
      },
      {
        name: "disable",
        description: "Keep a skill installed but stop using it",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: "name", description: "Name of the skill", type: ApplicationCommandOptionType.String, required: true },
        ],
      },
    ],
  },
  {
    name: "cron",
    description: "View and manage scheduled cron jobs",
    options: [
      {
        name: "list",
        description: "List all cron jobs",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "show",
        description: "Show details for a specific cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "add",
        description: "Add a new cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Job name",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "schedule",
            description: "Cron expression (e.g. '0 9 * * *') or interval (e.g. 'every 30m')",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "message",
            description: "Agent prompt message to execute on each run",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "channel",
            description: "Channel to deliver results to (defaults to current)",
            type: ApplicationCommandOptionType.Channel,
            required: false,
          },
          {
            name: "timezone",
            description: "Timezone for cron expression (e.g. America/Los_Angeles)",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
          {
            name: "model",
            description: "Model for this job only (defaults to the global selection)",
            type: ApplicationCommandOptionType.String,
            required: false,
            autocomplete: true,
          },
        ],
      },
      {
        name: "set-model",
        description: "Set or clear the model override for an existing job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "model",
            description: "Model to use, or 'default' to inherit the global selection",
            type: ApplicationCommandOptionType.String,
            required: true,
            autocomplete: true,
          },
        ],
      },
      {
        name: "remove",
        description: "Remove a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to remove",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "enable",
        description: "Enable a disabled cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to enable",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "disable",
        description: "Disable a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to disable",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "run",
        description: "Force-run a cron job immediately",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID to run",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      },
      {
        name: "history",
        description: "Show recent run history for a cron job",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "id",
            description: "Job ID",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
          {
            name: "limit",
            description: "Number of entries to show (default 10)",
            type: ApplicationCommandOptionType.Integer,
            required: false,
          },
        ],
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Interaction handler
// ---------------------------------------------------------------------------

/**
 * Answer an interaction from a user who may not use the bot. Discord shows
 * "interaction failed" if we say nothing, so reply — ephemerally, so nothing is
 * posted in the channel — and never run the handler.
 */
async function denyInteraction(interaction: Interaction): Promise<void> {
  const id = interaction.user?.id;
  const reason = whyRefused(id);
  console.log(`[bot] Denied interaction from ${reason ? `allowed user ${id}: ${reason}` : `non-allowlisted user ${id}`}`);
  try {
    if (interaction.isAutocomplete()) {
      await interaction.respond([]);
    } else if (interaction.isRepliable()) {
      await interaction.reply({ content: "You don't have access to this bot.", ephemeral: true });
    }
  } catch {
    // Expired or already answered — nothing more to do.
  }
}

export async function handleInteraction(interaction: Interaction): Promise<void> {
  // A guest's button in a guest thread; everything else goes on to the allowlist.
  // Checked without an await: /clear must take effect before the next message.
  const guestThread = guestButtonThread(interaction);
  if (guestThread) {
    await handleGuestButton(interaction as ButtonInteraction | ModalSubmitInteraction, guestThread);
    return;
  }

  // Access control: every command, button, select, modal and autocomplete.
  if (!isUserAllowed(interaction.user?.id)) {
    await denyInteraction(interaction);
    return;
  }

  // Autocomplete first — it is the only latency-bound interaction type
  // (Discord allows a single response within ~3s and has no defer equivalent).
  if (interaction.isAutocomplete()) {
    await handleAutocomplete(interaction);
    return;
  }

  // Subagent board controls and the steer modal they open.
  if (
    (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) &&
    isSubagentCustomId(interaction.customId)
  ) {
    await handleSubagentInteraction(interaction);
    return;
  }

  // Browser board buttons and the hand-back modal they open.
  if ((interaction.isButton() || interaction.isModalSubmit()) && isBrowserCustomId(interaction.customId)) {
    await handleBrowserInteraction(interaction);
    return;
  }

  // Handle button / select menu interactions
  if (interaction.isButton() || interaction.isStringSelectMenu()) {
    // ask_user answers: customId is `q:<questionId>:<optionIndex|select>`
    const parsed = parseQuestionCustomId(interaction.customId);
    if (parsed) {
      await handleQuestionAnswer(interaction, parsed.questionId, parsed.optionIndex);
      return;
    }
    await interaction.reply({ content: "Interaction received.", ephemeral: true });
    return;
  }

  // Only handle slash commands from here
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  try {
    switch (commandName) {
      case "ping":
        await handlePing(interaction);
        break;
      case "config":
        await handleConfig(interaction);
        break;
      case "clear":
        await handleClear(interaction);
        break;
      case "stop":
        await handleStop(interaction);
        break;
      case "stopall":
        await handleStopAll(interaction);
        break;
      case "interrupt":
        await handleInterrupt(interaction);
        break;
      case "soul":
        await handleSoul(interaction);
        break;
      case "logs":
        await handleLogs(interaction);
        break;
      case "model":
        await handleModel(interaction);
        break;
      case "skills":
        await handleSkills(interaction);
        break;
      case "cron":
        await handleCron(interaction);
        break;
      case "restart": {
        const liveSessions = activeSdkSessionCount();
        await interaction.reply({
          content:
            liveSessions > 0
              ? `Restarting... (stopping ${liveSessions} session(s) first — their context is resumed after the restart)`
              : "Restarting...",
          ephemeral: true,
        });
        triggerRestart();
        break;
      }
      case "local":
        await handleLocal(interaction);
        break;
      case "thread":
        await handleThread(interaction);
        break;
      case "fork":
        await handleFork(interaction);
        break;
      case "progress":
        await handleProgress(interaction);
        break;
      case "cache":
        await handleTuning(interaction, "cache", interaction.options.getString("time"));
        break;
      case "effort":
        await handleTuning(interaction, "effort", interaction.options.getString("level"));
        break;
      default:
        await interaction.reply({
          content: `Unknown command: \`/${commandName}\``,
          ephemeral: true,
        });
    }
  } catch (err) {
    console.error(`[bot] Error handling /${commandName}:`, err);
    const content = "Sorry, something went wrong processing that command.";
    if (interaction.replied || interaction.deferred) {
      await interaction.editReply({ content });
    } else {
      await interaction.reply({ content, ephemeral: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Autocomplete
// ---------------------------------------------------------------------------

/**
 * Route autocomplete requests. Always responds — Discord leaves the dropdown
 * stuck on "loading options" if a request goes unanswered.
 */
async function handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  try {
    const focused = interaction.options.getFocused(true);
    const wantsModel =
      (interaction.commandName === "model" && focused.name === "name") ||
      (interaction.commandName === "cron" && focused.name === "model");

    if (interaction.commandName === "thread" && focused.name === "model") {
      await respondWithThreadModelChoices(interaction, focused.value);
      return;
    }

    if (interaction.commandName === "local" && focused.name === "server") {
      await interaction.respond(modelServerChoices(focused.value).slice(0, AUTOCOMPLETE_LIMIT));
      return;
    }

    if (wantsModel) {
      // `auto` means "the router decides", which only /model has — a cron job
      // with no model inherits the chain, it is never routed.
      await respondWithModelChoices(interaction, focused.value, {
        offerAuto: interaction.commandName === "model",
      });
      return;
    }

    await interaction.respond([]);
  } catch (err) {
    console.error("[bot] Autocomplete failed:", err);
    if (!interaction.responded) {
      await interaction.respond([]).catch(() => {});
    }
  }
}

/** The model servers whose name matches, as choices. Discord takes 100 characters. */
function modelServerChoices(query: string): { name: string; value: string }[] {
  const q = query.trim().toLowerCase();
  return listModelServers()
    .filter((server) => server.name.includes(q))
    .map(({ name, model, description }) => ({
      name: `${name} — ${model}${description ? ` (${description})` : ""}`.slice(0, 100),
      value: name,
    }));
}

/** The names people can use now: "`local`, `free`". */
function modelServerList(): string {
  return listModelServers().map(({ name }) => `\`${name}\``).join(", ");
}

/** `/thread model:` — model servers and auto first, then the cached catalog. */
async function respondWithThreadModelChoices(
  interaction: AutocompleteInteraction,
  query: string,
): Promise<void> {
  const cached = getCachedSelectableModelIds();
  warmModelCache();
  const q = query.trim().toLowerCase();
  // One place is kept for `auto`.
  const choices = modelServerChoices(query).slice(0, AUTOCOMPLETE_LIMIT - 1);
  if (!q || "auto".includes(q)) {
    const name = isModelRouterEnabled() ? "auto — the router picks one" : "auto — the bot's current model";
    choices.push({ name, value: "auto" });
  }
  for (const id of rankModelIds(cached ?? knownModelIds(), query)) {
    if (choices.length >= AUTOCOMPLETE_LIMIT) break;
    choices.push({ name: id, value: id });
  }
  await interaction.respond(choices);
}

/**
 * Offer model choices from the cached catalog only.
 *
 * This path never awaits the network: autocomplete must answer within ~3s and
 * the catalog fetch timeout alone is 5s. A cold cache falls back to the
 * built-in list and triggers a background warm so the next keystroke is live.
 */
async function respondWithModelChoices(
  interaction: AutocompleteInteraction,
  query: string,
  opts: { offerAuto?: boolean } = {},
): Promise<void> {
  const cached = getCachedSelectableModelIds();
  warmModelCache();

  // The ● marks what is *pinned*, not what resolveModel() falls back to —
  // when nothing is pinned the answer is "auto" (or the env/default chain),
  // and marking the fallback model made auto mode look like a pin.
  const pinned = getSelectedModel();
  const q = query.trim().toLowerCase();
  const auto = isAutoMode();
  const choices: { name: string; value: string }[] = [];

  if (opts.offerAuto && (q.length === 0 || AUTO_MODEL_VALUE.includes(q))) {
    const m = getRouterModels();
    choices.push({
      name: `${auto ? "● " : ""}auto — router picks ${shortModelName(m.coding)} / ${shortModelName(m.common)} per thread`,
      value: AUTO_MODEL_VALUE,
    });
  }
  if (opts.offerAuto && (q.length === 0 || "default".includes(q))) {
    choices.push({ name: `${auto || pinned ? "" : "● "}default — nothing pinned, router off`, value: "default" });
  }

  for (const id of rankModelIds(cached ?? knownModelIds(), query)) {
    if (choices.length >= AUTOCOMPLETE_LIMIT) break;
    choices.push({ name: id === pinned ? `● ${id}` : id, value: id });
  }

  await interaction.respond(choices);
}

// ---------------------------------------------------------------------------
// /model
// ---------------------------------------------------------------------------

/** Option values meaning "no explicit model — inherit whatever is configured". */
const INHERIT_MODEL_VALUES = new Set([
  "default",
  "auto",
  "inherit",
  "global",
  "none",
  "clear",
  "reset",
]);

type ModelOptionResult =
  | { ok: true; model?: string; warning?: string }
  | { ok: false; error: string };

/**
 * Validate a user-supplied model id against the model catalog.
 *
 * `model: undefined` means the sentinel was used and the caller should clear
 * whatever override it manages. Awaits the catalog, so callers must already
 * have deferred the interaction.
 */
async function validateModelOption(raw: string): Promise<ModelOptionResult> {
  const cleaned = cleanModelName(raw);
  if (!cleaned || INHERIT_MODEL_VALUES.has(cleaned.toLowerCase())) {
    return { ok: true, model: undefined };
  }
  const serverNote = serverNotModelNote(cleaned);
  if (serverNote) return { ok: false, error: `❌ ${serverNote}` };

  const offered = (l: { models: { id: string }[] }) => isModelOffered(cleaned, l.models.map((m) => m.id));
  let list = await listModels();
  // A model added since the last fetch is not in the cached list yet.
  if (!offered(list) && list.source === "cache") list = await listModels({ force: true });
  if (offered(list)) {
    return { ok: true, model: cleaned };
  }

  // Catalog unreachable — accept rather than block a legitimate id, but say so.
  if (list.source === "fallback") {
    return {
      ok: true,
      model: cleaned,
      warning: "the model list could not be read, so this is not verified",
    };
  }

  const suggestions = rankModelIds(selectableModelIds(list), cleaned).slice(0, 8);
  const hint = suggestions.length
    ? `\n\nClosest matches:\n${suggestions.map((s) => `• \`${s}\``).join("\n")}`
    : "\n\nStart typing in the option to see what is available.";
  return { ok: false, error: `❌ \`${cleaned}\` is not a model this endpoint offers.${hint}` };
}

/** Appended to `/model set` replies when SDK_ANTHROPIC_MODEL is in effect (no saved selection). */
function pinWarning(): string {
  const w = describeSdkPinOverride(getEffectiveSdkModelPin(), getSelectedModel());
  return w ? `\n${w}` : "";
}

async function handleModel(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  // Both paths may await the catalog, which can exceed the 3s ack deadline.
  await interaction.deferReply({ ephemeral: true });

  if (interaction.options.getSubcommand() === "show") {
    const { channelId, channel, guildId } = interaction;
    const isThread = Boolean(channel && "isThread" in channel && channel.isThread());
    const parentId = isThread && channel && "parentId" in channel ? channel.parentId : null;
    const embed =
      isThread || !guildId
        ? buildConversationView(channelId, parentId)
        : buildDefaultsView(channelId, await listModels());
    await interaction.editReply({ embeds: [embed] });
    return;
  }

  await interaction.editReply({ content: await setModel(interaction.options.getString("name", true)) });
}

/** `/model set`: pin a model, hand over to the router (`auto`), or neither (`default`). */
async function setModel(name: string): Promise<string> {
  const result = await validateModelOption(name);
  if (!result.ok) return result.error;

  const running = "\n-# Running conversations keep their model until they restart (`/clear` forces that).";

  if (result.model) {
    setSelectedModel(result.model);
    return (
      `${result.warning ? "⚠️" : "✅"} Model set to \`${result.model}\` everywhere` +
      `${result.warning ? `, but ${result.warning}` : ""}.` +
      (isModelRouterEnabled() ? " The router stands down until `/model set name:auto`." : "") +
      running +
      (setUpProviders().length > 1 ? "\n-# A thread that already has a conversation stays with the agent it started with." : "")
    );
  }

  if (cleanModelName(name).toLowerCase() === AUTO_MODEL_VALUE) {
    enableAutoMode();
    const envPin = getSdkModelPin();
    return (
      `✅ **Auto**: each new thread is routed by its message: ${routerTierSummary()}. ` +
      `Cron jobs without their own model use \`${envPin ?? describeModelResolution().model}\`.` +
      (envPin ? `\n-# Overrides \`SDK_ANTHROPIC_MODEL\` (\`${envPin}\`) for conversations.` : "") +
      running
    );
  }

  clearSelectedModel();
  setModelRouterEnabled(false);
  const after = describeModelResolution();
  const envPin = getEffectiveSdkModelPin();
  return (
    `✅ Back to the default: \`${envPin ?? after.model}\` ` +
    `(${envPin ? "`SDK_ANTHROPIC_MODEL` env" : describeSource(after.source)}), router off.` +
    pinWarning() +
    running
  );
}

// ---------------------------------------------------------------------------
// /ping
// ---------------------------------------------------------------------------

function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(" ");
}

async function handlePing(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const client = interaction.client;

  // WebSocket heartbeat latency
  const wsLatency = client.ws.ping;

  // Uptime
  const uptime = Date.now() - bootTime;

  // Health checks
  const dbOk = (() => {
    try {
      getDb().prepare("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  })();

  const discordOk = client.ws.status === 0;
  const allHealthy = dbOk && discordOk;

  const statusEmoji = allHealthy ? "🟢" : "🔴";
  const statusText = allHealthy ? "All systems operational" : "Degraded";

  const embed = new EmbedBuilder()
    .setTitle(`${statusEmoji} Bot Status`)
    .addFields(
      {
        name: "Latency",
        value: `🏓 **${wsLatency}ms** (WebSocket)`,
        inline: true,
      },
      {
        name: "Uptime",
        value: `⏱️ ${formatUptime(uptime)}`,
        inline: true,
      },
      {
        name: "Health",
        value: [
          `${dbOk ? "✅" : "❌"} Database`,
          `${discordOk ? "✅" : "❌"} Discord Gateway`,
        ].join("\n"),
        inline: false,
      },
      {
        name: "Status",
        value: statusText,
        inline: false,
      },
      ...(activeSdkSessionCount() > 0
        ? [
            {
              name: "Sessions",
              value: describeLiveSessions(),
              inline: false,
            },
          ]
        : []),
    )
    .setColor(allHealthy ? 0x57f287 : 0xed4245)
    .setTimestamp();

  await interaction.reply({ embeds: [embed] });
}

// ---------------------------------------------------------------------------
// /config
// ---------------------------------------------------------------------------

/** The channel whose settings decide who gets an answer: a thread follows its parent. */
function settingsChannelId(interaction: import("discord.js").ChatInputCommandInteraction): string {
  const { channel } = interaction;
  const parentId = channel && "isThread" in channel && channel.isThread() ? channel.parentId : null;
  return parentId ?? interaction.channelId;
}

/** Which messages get an answer here, by the same rules as messages.ts. */
function describeAnswers(interaction: import("discord.js").ChatInputCommandInteraction): string {
  if (!interaction.guildId) return "Every message";
  if (isMentionOnlyGuild(interaction.guildId)) return "Mentions (set for the whole server)";
  return getChannelConfig(settingsChannelId(interaction))?.settings?.monitor === true ? "Every message" : "Mentions";
}

/** Discord refuses an embed field over 1024 characters, and a prompt can have 6000. */
function fitEmbedField(text: string): string {
  if (text.length <= 1024) return text;
  const note = `…\n_(shortened: ${text.length.toLocaleString("en-US")} characters in all)_`;
  // Do not end on the first half of an emoji.
  return text.slice(0, 1024 - note.length).replace(/[\uD800-\uDBFF]$/, "") + note;
}

async function handleConfig(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();
  const channelId = interaction.channelId;

  switch (subcommand) {
    case "show": {
      const config = getChannelConfig(channelId);

      const embed = new EmbedBuilder()
        .setTitle("Channel Configuration")
        .addFields(
          {
            name: "Channel",
            value: `<#${channelId}>`,
            inline: true,
          },
          {
            name: "Enabled",
            value: config ? (config.enabled ? "Yes" : "No") : "Yes (default)",
            inline: true,
          },
          {
            name: "Answers",
            value: describeAnswers(interaction),
            inline: true,
          },
          {
            name: "System Prompt",
            value: fitEmbedField(config?.systemPrompt || "_Not set_"),
          },
        )
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "set-prompt": {
      const prompt = interaction.options.getString("prompt", true);

      setChannelConfig(channelId, {
        guildId: interaction.guildId ?? undefined,
        systemPrompt: prompt,
      });

      await interaction.reply({
        content: "Channel system prompt updated." + sessionPromptNote(),
        ephemeral: true,
      });
      console.log(`[bot] System prompt set for channel ${channelId}`);
      break;
    }

    case "clear-prompt": {
      if (getChannelConfig(channelId)?.systemPrompt) setChannelConfig(channelId, { systemPrompt: "" });
      // A thread without a prompt of its own gets the one of its channel.
      const parentId = settingsChannelId(interaction);
      const inherited = parentId !== channelId && getChannelConfig(parentId)?.systemPrompt?.trim();
      const content = inherited
        ? `This thread has no system prompt of its own now. The one of <#${parentId}> still applies: use \`/config clear-prompt\` there to remove it.`
        : "This channel has no system prompt now.";
      await interaction.reply({ content: content + sessionPromptNote(), ephemeral: true });
      break;
    }

    case "toggle": {
      const existing = getChannelConfig(channelId);
      const newEnabled = existing ? !existing.enabled : false;

      setChannelConfig(channelId, {
        guildId: interaction.guildId ?? undefined,
        enabled: newEnabled,
      });

      await interaction.reply({
        content: `Bot is now **${newEnabled ? "enabled" : "disabled"}** in this channel.`,
        ephemeral: true,
      });
      console.log(`[bot] Channel ${channelId} toggled to enabled=${newEnabled}`);
      break;
    }

    case "answer-all": {
      if (!interaction.guildId) {
        await interaction.reply({ content: "I already answer every direct message.", ephemeral: true });
        return;
      }
      if (isMentionOnlyGuild(interaction.guildId)) {
        await interaction.reply({
          content: "In this server I only answer mentions. That is set by `discord.mentionOnlyGuildIds` in `data/config.json`.",
          ephemeral: true,
        });
        return;
      }
      const monitor = interaction.options.getBoolean("enabled", true);
      const target = settingsChannelId(interaction);
      setChannelConfig(target, {
        guildId: interaction.guildId,
        settings: { ...(getChannelConfig(target)?.settings ?? {}), monitor },
      });
      await interaction.reply({
        content: `In <#${target}> I now answer ${monitor ? "every message" : "only when mentioned"}.`,
        ephemeral: true,
      });
      console.log(`[bot] Channel ${target} answers ${monitor ? "every message" : "mentions only"}`);
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown config subcommand.",
        ephemeral: true,
      });
  }
}

// ---------------------------------------------------------------------------
// /clear
// ---------------------------------------------------------------------------

async function handleClear(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const isDM = !interaction.guildId;
  const isThread =
    interaction.channel &&
    "isThread" in interaction.channel &&
    typeof interaction.channel.isThread === "function"
      ? interaction.channel.isThread()
      : false;

  // The context the model reads lives inside the SDK session, not in our
  // conversation rows — so the reset that matters is stopping the session and
  // forgetting its resume id. Scope, not one channel: sessions are keyed to
  // threads, so /clear in the parent channel resets the channel *and* the
  // threads under it, running or idle, which otherwise kept their context while
  // this reported success.
  const { stopped, idle } = await resetSdkSessionScope(interaction.channelId);

  // Our own rows are still what /history and the archive read, so clear them
  // too — otherwise a cleared channel keeps replaying in the transcript.
  const session = resolveSession({
    threadId: isThread && interaction.channel ? interaction.channel.id : undefined,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    guildId: interaction.guildId ?? undefined,
    isDM,
  });
  clearSession(session.id);
  // From here on the history tools leave out everything said before now, here
  // and in the threads below.
  setChannelConfig(interaction.channelId, {
    guildId: interaction.guildId ?? undefined,
    clearedAt: Date.now(),
  });

  await interaction.reply({
    content:
      stopped > 0 || idle > 0
        ? `Dropped the context of ${stopped} running and ${idle} idle session(s). The next message starts fresh.`
        : "No session here — cleared the conversation rows, so the next message starts fresh.",
    ephemeral: true,
  });
  console.log(
    `[bot] Session scope ${interaction.channelId} reset by ${interaction.user.tag}`,
  );
}

// ---------------------------------------------------------------------------
// /stop (scoped to this channel/thread) and /stopall (global)
// ---------------------------------------------------------------------------

async function handleStop(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const scoped = sdkSessionChannelIdsUnder(interaction.channelId);
  if (scoped.length === 0) {
    await interaction.reply({
      content: "No active session here to stop. (`/stopall` stops every session.)",
      ephemeral: true,
    });
    return;
  }
  const count = await stopSdkSessionsUnder(interaction.channelId);
  await interaction.reply({
    content: `🛑 Stopped **${count}** session(s) here:\n${scoped
      .map((id) => `\`${id}\``)
      .join("\n")}`,
    ephemeral: true,
  });
  console.log(`[bot] ${count} session(s) stopped in ${interaction.channelId} by ${interaction.user.tag}`);
}

async function handleStopAll(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const sdkChannels = activeSdkChannelIds();

  if (sdkChannels.length === 0) {
    await interaction.reply({
      content: "No active sessions to stop.",
      ephemeral: true,
    });
    return;
  }

  // A session is an SDK child process — stopping one kills the child and, with
  // it, any shell commands it spawned.
  const sdkCount = await stopAllSdkSessions();

  await interaction.reply({
    content: `🛑 Stopped **${sdkCount}** active session(s):\n${sdkChannels
      .map((channelId) => `\`${channelId}\``)
      .join("\n")}`,
    ephemeral: true,
  });
  console.log(`[bot] ${sdkCount} session(s) stopped by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /interrupt
//
// Unlike /stopall (global, kills sessions) this is scoped to the channel or
// thread it is used in, and keeps the session and its context alive.
// ---------------------------------------------------------------------------

async function handleInterrupt(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  // Sessions are keyed to threads, so in the parent channel this means the ones
  // under it.
  if (sdkSessionChannelIdsUnder(channelId).length === 0) {
    await interaction.reply({ content: "No active session here.", ephemeral: true });
    return;
  }
  // A turn can take longer to end than Discord waits for an answer.
  await interaction.deferReply();
  let result = await interruptSdkSession(channelId);
  if (!result) {
    const under = await interruptSdkSessionsUnder(channelId);
    if (under.length > 1) {
      const ok = under.filter((entry) => entry.result.ok).length;
      const dropped = under.reduce((sum, e) => sum + e.result.dropped, 0);
      await interaction.editReply(
        `⏹️ Interrupted **${ok}/${under.length}** session(s) in this channel's threads. Dropped **${dropped}** queued message(s).`,
      );
      console.log(`[bot] ${under.length} turn(s) under ${channelId} interrupted by ${interaction.user.tag}`);
      return;
    }
    result = under[0]?.result ?? null;
  }
  if (!result) {
    await interaction.editReply("No active session here.");
    return;
  }

  const was = result.lastTool ? ` (was **${result.lastTool}**)` : "";

  if (!result.ok) {
    await interaction.editReply(`⚠️ Interrupt failed${was}. Dropped **${result.dropped}** queued message(s).`);
    return;
  }

  const extra =
    result.stillQueued.length > 0
      ? ` **${result.stillQueued.length}** message(s) already handed over will still run.`
      : "";
  await interaction.editReply(`⏹️ Interrupted mid-run${was}. Dropped **${result.dropped}** queued message(s).${extra}`);
  console.log(
    `[bot] turn in ${channelId} interrupted by ${interaction.user.tag}`,
  );
}

// ---------------------------------------------------------------------------
// Session-scoped setting notes
// ---------------------------------------------------------------------------

/**
 * Suffix for settings a session only reads when it starts.
 *
 * A session's system prompt is fixed for its lifetime, so a channel prompt
 * changed mid-session applies from the next one.
 */
function sessionPromptNote(): string {
  return "\n-# A running session keeps the prompt it started with — `/clear` here to apply it now.";
}

/**
 * Suffix for skill changes, which a session only sees in its start-up prompt.
 *
 * Skills are global, so this is keyed on live sessions rather than the invoking
 * channel — and stays empty when none are running.
 */
/**
 * Live sessions with the model each child *reported* in its handshake — read
 * from the session instance, never from `/model` or the env, so it shows what is
 * actually running. `pending` means the child has not handshaked yet.
 */
function describeLiveSessions(): string {
  const live = activeSdkSessions();
  if (live.length === 0) return "none";
  const lines = live.slice(0, 15).map((s) => {
    const model = s.model ? `\`${shortModelName(s.model)}\`` : "pending";
    return `${modelFamilyEmoji(s.model)} <#${s.channelId}> — ${model}`;
  });
  if (live.length > 15) lines.push(`… and ${live.length - 15} more`);
  return lines.join("\n");
}

function sessionSkillsNote(): string {
  const live = activeSdkSessionCount();
  return live > 0
    ? `\n-# ${live} running session(s) keep the skill list they started with — \`/clear\` in the channel to reload.`
    : "";
}

// ---------------------------------------------------------------------------
// /skills
// ---------------------------------------------------------------------------

async function handleSkills(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  if (!skillService) {
    await interaction.reply({
      content: "Skills service is not available.",
      ephemeral: true,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand();

  switch (subcommand) {
    case "list": {
      const skills = skillService.list();

      if (skills.length === 0) {
        await interaction.reply({
          content: "No skills installed.",
          ephemeral: true,
        });
        return;
      }

      // One embed per message: Discord limits an embed description to 4096
      // characters and all embeds of a message to 6000 combined
      // (see src/bot/skills-list.ts).
      const pages = buildSkillListPages(skills);
      for (const [i, page] of pages.entries()) {
        const embed = new EmbedBuilder()
          .setTitle(
            pages.length > 1
              ? `Installed Skills (${i + 1}/${pages.length})`
              : "Installed Skills",
          )
          .setDescription(page)
          .setColor(0x5865f2);
        if (i === pages.length - 1) {
          embed.setFooter({ text: `${skills.length} skill(s)` });
        }

        if (i === 0) {
          await interaction.reply({ embeds: [embed], ephemeral: true });
        } else {
          await interaction.followUp({ embeds: [embed], ephemeral: true });
        }
      }
      break;
    }

    case "add-github": {
      const url = interaction.options.getString("url", true);
      const name = interaction.options.getString("name") ?? undefined;

      await interaction.deferReply({ ephemeral: true });

      try {
        const skill = await skillService.installFromGitHub({ url, name });
        await interaction.editReply({
          content: `Skill **${skill.name}** installed from GitHub.` + sessionSkillsNote(),
        });
        console.log(`[bot] Skill installed via /skills add-github: ${skill.name}`);
      } catch (err) {
        await interaction.editReply({
          content: `Failed to install skill: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case "add-file": {
      const attachment = interaction.options.getAttachment("file", true);
      const name = interaction.options.getString("name") ?? undefined;

      await interaction.deferReply({ ephemeral: true });

      try {
        // Fetch the attachment content
        const response = await fetch(attachment.url);
        if (!response.ok) {
          await interaction.editReply({
            content: `Failed to download attachment: ${response.statusText}`,
          });
          return;
        }
        const content = await response.text();

        const skill = await skillService.installFromUpload({ content, name });
        await interaction.editReply({
          content:
            `Skill **${skill.name}** installed from upload.` +
            (skill.enabled ? "" : " It is still disabled: `/skills enable` turns it on.") +
            sessionSkillsNote(),
        });
        console.log(`[bot] Skill installed via /skills add-file: ${skill.name}`);
      } catch (err) {
        await interaction.editReply({
          content: `Failed to install skill: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case "remove": {
      const name = interaction.options.getString("name", true);
      const skill = skillService.getByName(name);

      if (!skill) {
        await interaction.reply({
          content: `Skill **${name}** not found.`,
          ephemeral: true,
        });
        return;
      }

      const removed = skillService.remove(skill.id);
      if (!removed) {
        await interaction.reply({
          content: `Failed to remove skill **${name}**.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: `Skill **${name}** removed.` + sessionSkillsNote(),
        ephemeral: true,
      });
      console.log(`[bot] Skill removed via /skills remove: ${name}`);
      break;
    }

    case "enable":
    case "disable": {
      const enabled = subcommand === "enable";
      const name = interaction.options.getString("name", true);
      const skill = skillService.getByName(name);
      const updated = skill && (await skillService.update(skill.id, { enabled }));
      await interaction.reply({
        content: updated ? `Skill **${name}** ${subcommand}d.${sessionSkillsNote()}` : `Skill **${name}** not found.`,
        ephemeral: true,
      });
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown skills subcommand.",
        ephemeral: true,
      });
  }
}

// ---------------------------------------------------------------------------
// /cron
// ---------------------------------------------------------------------------

function formatSchedule(schedule: CronSchedule): string {
  switch (schedule.type) {
    case "at":
      return `Once at <t:${Math.floor(schedule.timestamp / 1000)}:F>`;
    case "every": {
      const ms = schedule.intervalMs;
      if (ms < 60_000) return `Every ${Math.round(ms / 1000)}s`;
      if (ms < 3_600_000) return `Every ${Math.round(ms / 60_000)}m`;
      if (ms < 86_400_000) return `Every ${Math.round(ms / 3_600_000)}h`;
      return `Every ${Math.round(ms / 86_400_000)}d`;
    }
    case "cron":
      return `\`${schedule.expression}\`${schedule.tz ? ` (${schedule.tz})` : ""}`;
    default:
      return "Unknown";
  }
}

function formatPayload(payload: CronPayload): string {
  if (payload.kind === "systemEvent") {
    return `System event: ${payload.text}`;
  }
  if (payload.kind === "agentTurn") {
    const msg = payload.message.length > 100
      ? payload.message.slice(0, 100) + "…"
      : payload.message;
    const model = payload.model ? ` · model: \`${payload.model}\`` : "";
    return `Agent turn: ${msg}${model}`;
  }
  return "Unknown";
}

/** The line under a job in /cron list that says what went wrong, or nothing. */
function formatJobProblem(job: CronJob): string {
  const { lastRunStatus, lastError, retry } = job.state;
  if (!lastRunStatus || lastRunStatus === "ok") return "";
  const reason = lastError ? `: \`${lastError.slice(0, 100)}\`` : "";
  if (retry) {
    return `\n  ⚠️ No connection, tried ${retry.attempts} time${retry.attempts === 1 ? "" : "s"} so far${reason}`;
  }
  if (job.enabled) return `\n  ❌ Last run failed${reason}`;
  return `\n  ❌ ${lastRunStatus === "skipped" ? "Skipped" : "Failed"}${reason}`;
}

/** Model a job will run on, distinguishing a per-job override from the global one. */
function formatJobModel(job: CronJob): string {
  if (job.payload.kind !== "agentTurn") return "—";
  return job.payload.model
    ? `\`${job.payload.model}\` (job override)`
    : `\`${resolveModel()}\` (global)`;
}

/**
 * True when this job's run is handed to an agent's session, in a thread of its
 * own. Every `agentTurn` job is; `systemEvent` jobs never run an agent at
 * all.
 */
function isAgentJob(job: CronJob): boolean {
  return job.payload.kind === "agentTurn";
}

/**
 * Parse a schedule string from the user into a CronSchedule.
 */
function parseScheduleInput(input: string, tz?: string): CronSchedule {
  const everyMatch = input.match(/^every\s+(\d+)\s*(s|sec|second|seconds|m|min|minute|minutes|h|hr|hour|hours|d|day|days)$/i);
  if (everyMatch) {
    const value = parseInt(everyMatch[1], 10);
    const unit = everyMatch[2].toLowerCase();
    let ms: number;
    if (unit.startsWith("s")) ms = value * 1000;
    else if (unit.startsWith("m")) ms = value * 60_000;
    else if (unit.startsWith("h")) ms = value * 3_600_000;
    else ms = value * 86_400_000;
    return { type: "every", intervalMs: ms };
  }

  // Otherwise treat as cron expression
  return { type: "cron", expression: input.trim(), tz };
}

/** `/cron` subcommands that make a job run, or decide what it runs on. */
const CRON_STARTS_WORK = new Set(["add", "run", "enable", "set-model"]);

/** What to tell this person when the agent that would run the job, in that channel and on its model, is not for them. */
function jobRefusal(userId: string, payload: CronPayload, channelId = ""): string | undefined {
  if (payload.kind !== "agentTurn") return undefined;
  const refused = refusedProvider(userId, channelId, getChannelConfig(channelId)?.parentId, payload.model);
  return refused && refusalNote(refused);
}

/**
 * The same for a job that is already there, before this person changes or starts
 * it. It keeps running as whoever added it, so that person must be allowed too.
 */
function jobChangeRefusal(userId: string, job: CronJob, payload: CronPayload = job.payload): string | undefined {
  const delivery = cronService?.resolveDelivery(job);
  const refusal = jobRefusal(userId, payload, delivery?.channelId);
  const runsAs = delivery?.mentionUser;
  if (refusal || !runsAs || runsAs === userId || payload.kind !== "agentTurn") return refusal;
  const channelId = delivery.channelId;
  const refused = refusedProvider(runsAs, channelId, getChannelConfig(channelId)?.parentId, payload.model);
  return refused && `This job runs as <@${runsAs}>, who may not use ${refused.label}. Add it again yourself to run it there.`;
}

async function handleCron(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  if (!cronService) {
    await interaction.reply({
      content: "Cron service is not available.",
      ephemeral: true,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand();
  if (CRON_STARTS_WORK.has(subcommand) && !mayScheduleJobs(interaction.user.id)) {
    await interaction.reply({
      content: "An agent runs on the operator's own subscription here, so only they can add, change or run jobs.",
      ephemeral: true,
    });
    return;
  }

  switch (subcommand) {
    case "list": {
      const jobs = cronService.list();

      if (jobs.length === 0) {
        await interaction.reply({
          content: "No cron jobs configured.",
          ephemeral: true,
        });
        return;
      }

      const lines = jobs.map((job) => {
        const status = job.enabled ? "🟢" : "🔴";
        const schedule = formatSchedule(job.schedule);
        const nextRun = job.state.nextRunAtMs
          ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
          : "—";
        // Only annotate overrides, so jobs on the global model render unchanged.
        const model =
          job.payload.kind === "agentTurn" && job.payload.model
            ? ` · Model: \`${job.payload.model}\``
            : "";
        const agent = isAgentJob(job) ? " · agent" : "";
        return `${status} **${job.name}** (\`${job.id}\`)\n  Schedule: ${schedule} · Next: ${nextRun}${model}${agent}${formatJobProblem(job)}`;
      });

      const embed = new EmbedBuilder()
        .setTitle("⏰ Cron Jobs")
        .setDescription(lines.join("\n\n").slice(0, 4096)) // Discord's limit
        .setFooter({ text: `${jobs.length} job(s)` })
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "show": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const embed = buildJobDetailEmbed(job);
      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    case "add": {
      const name = interaction.options.getString("name", true);
      const scheduleInput = interaction.options.getString("schedule", true);
      const message = interaction.options.getString("message", true);
      const channel = interaction.options.getChannel("channel");
      const timezone = interaction.options.getString("timezone") ?? undefined;
      const modelInput = interaction.options.getString("model");

      const deliveryChannelId = channel?.id ?? interaction.channelId;

      // Validating the model awaits the catalog, which can outlast the 3s
      // ack deadline, so defer before doing any of it.
      await interaction.deferReply({ ephemeral: true });

      let schedule: CronSchedule;
      try {
        schedule = parseScheduleInput(scheduleInput, timezone);
      } catch {
        await interaction.editReply({
          content: `Invalid schedule: \`${scheduleInput}\`. Use a cron expression or \`every <N>m/h/d\`.`,
        });
        return;
      }

      let model: string | undefined;
      let modelWarning: string | undefined;
      if (modelInput) {
        const result = await validateModelOption(modelInput);
        if (!result.ok) {
          await interaction.editReply({ content: result.error });
          return;
        }
        model = result.model;
        modelWarning = result.warning;
      }

      const payload: CronPayload = { kind: "agentTurn", message, model };
      const refusal = jobRefusal(interaction.user.id, payload, deliveryChannelId);
      if (refusal) {
        await interaction.editReply({ content: refusal });
        return;
      }

      const delivery: CronDelivery = {
        channelId: deliveryChannelId,
        mentionUser: interaction.user.id,
      };

      const job = cronService.add({
        name,
        enabled: true,
        schedule,
        payload,
        delivery,
      });

      const nextRun = job.state.nextRunAtMs
        ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
        : "not scheduled";

      const modelNote = model
        ? `\nModel: \`${model}\`${modelWarning ? ` (⚠️ ${modelWarning})` : ""}`
        : "";

      const agentNote = isAgentJob(job)
        ? "\n-# Each run gets its own thread and session."
        : "";

      await interaction.editReply({
        content: `✅ Cron job **${name}** created (\`${job.id}\`). Next run: ${nextRun}${modelNote}${agentNote}`,
      });
      console.log(`[bot] Cron job created via /cron add: "${name}" (${job.id})`);
      break;
    }

    case "set-model": {
      const id = interaction.options.getString("id", true);
      const modelInput = interaction.options.getString("model", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({ content: `Job \`${id}\` not found.`, ephemeral: true });
        return;
      }

      if (job.payload.kind !== "agentTurn") {
        await interaction.reply({
          content: `Job **${job.name}** is a \`${job.payload.kind}\` job — only agent-turn jobs run a model.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      const result = await validateModelOption(modelInput);
      if (!result.ok) {
        await interaction.editReply({ content: result.error });
        return;
      }

      // The store shallow-merges patches at the top level, so the whole
      // payload has to be spread — patching `payload` replaces it outright.
      const payload = { ...job.payload, model: result.model };
      const refusal = jobChangeRefusal(interaction.user.id, job, payload);
      if (refusal) {
        await interaction.editReply({ content: refusal });
        return;
      }

      const updated = cronService.update(id, { payload });

      if (!updated) {
        await interaction.editReply({ content: `Failed to update job \`${id}\`.` });
        return;
      }

      const setModelNote = isAgentJob(job)
        ? "\n-# This job runs on a session that starts on this model."
        : "";

      await interaction.editReply({
        content:
          (result.model
            ? `${result.warning ? "⚠️" : "✅"} Job **${job.name}** will now run on \`${result.model}\`` +
              `${result.warning ? ` — ${result.warning}` : ""}.`
            : `✅ Job **${job.name}** now inherits the global model (\`${resolveModel()}\`).`) +
          setModelNote,
      });
      console.log(
        `[bot] Cron job model set via /cron set-model: "${job.name}" (${id}) → ${result.model ?? "inherit"}`,
      );
      break;
    }

    case "remove": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const removed = cronService.remove(id);
      await interaction.reply({
        content: removed
          ? `🗑️ Job **${job.name}** (\`${id}\`) removed.`
          : `Failed to remove job \`${id}\`.`,
        ephemeral: true,
      });
      if (removed) {
        console.log(`[bot] Cron job removed via /cron remove: "${job.name}" (${id})`);
      }
      break;
    }

    case "enable": {
      const id = interaction.options.getString("id", true);
      const found = cronService.get(id);
      const refusal = found && jobChangeRefusal(interaction.user.id, found);
      if (refusal) {
        await interaction.reply({ content: refusal, ephemeral: true });
        return;
      }

      const job = cronService.update(id, { enabled: true });

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      // The service switches a one-shot job without a run left off again.
      if (!job.enabled) {
        await interaction.reply({
          content: `🔴 Job **${job.name}** stays off: its time has passed. Use \`/cron run\` to run it now.`,
          ephemeral: true,
        });
        return;
      }

      const nextRun = job.state.nextRunAtMs
        ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>`
        : "not scheduled";

      await interaction.reply({
        content: `🟢 Job **${job.name}** enabled. Next run: ${nextRun}`,
        ephemeral: true,
      });
      console.log(`[bot] Cron job enabled via /cron enable: "${job.name}" (${id})`);
      break;
    }

    case "disable": {
      const id = interaction.options.getString("id", true);
      const job = cronService.update(id, { enabled: false });

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: `🔴 Job **${job.name}** disabled.`,
        ephemeral: true,
      });
      console.log(`[bot] Cron job disabled via /cron disable: "${job.name}" (${id})`);
      break;
    }

    case "run": {
      const id = interaction.options.getString("id", true);
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const refusal = jobChangeRefusal(interaction.user.id, job);
      if (refusal) {
        await interaction.reply({ content: refusal, ephemeral: true });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      try {
        await cronService.forceRun(id);
        await interaction.editReply({
          content: `▶️ Job **${job.name}** executed successfully.`,
        });
      } catch (err) {
        await interaction.editReply({
          content: `❌ Job **${job.name}** failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      console.log(`[bot] Cron job force-run via /cron run: "${job.name}" (${id})`);
      break;
    }

    case "history": {
      const id = interaction.options.getString("id", true);
      const limit = interaction.options.getInteger("limit") ?? 10;
      const job = cronService.get(id);

      if (!job) {
        await interaction.reply({
          content: `Job \`${id}\` not found.`,
          ephemeral: true,
        });
        return;
      }

      const runs = cronService.getRunHistory(id, limit);

      if (runs.length === 0) {
        await interaction.reply({
          content: `No run history for job **${job.name}**.`,
          ephemeral: true,
        });
        return;
      }

      const lines = runs.map((run) => {
        const status = run.status === "ok" ? "✅" : run.status === "error" ? "❌" : "⏭️";
        const time = `<t:${Math.floor(run.startedAt / 1000)}:R>`;
        const duration = `${Math.round((run.completedAt - run.startedAt) / 1000)}s`;
        const detail = run.error ? ` — \`${run.error.slice(0, 80)}\`` : "";
        return `${status} ${time} (${duration})${detail}`;
      });

      const embed = new EmbedBuilder()
        .setTitle(`📜 Run History — ${job.name}`)
        .setDescription(lines.join("\n"))
        .setFooter({ text: `Showing ${runs.length} most recent run(s)` })
        .setColor(0x5865f2);

      await interaction.reply({ embeds: [embed], ephemeral: true });
      break;
    }

    default:
      await interaction.reply({
        content: "Unknown cron subcommand.",
        ephemeral: true,
      });
  }
}

function buildJobDetailEmbed(job: CronJob): EmbedBuilder {
  const status = job.enabled ? "🟢 Enabled" : "🔴 Disabled";
  const schedule = formatSchedule(job.schedule);
  const payload = formatPayload(job.payload);
  const nextRun = job.state.nextRunAtMs
    ? `<t:${Math.floor(job.state.nextRunAtMs / 1000)}:F> (<t:${Math.floor(job.state.nextRunAtMs / 1000)}:R>)`
    : "—";
  const lastRun = job.state.lastRunAtMs
    ? `<t:${Math.floor(job.state.lastRunAtMs / 1000)}:R> — ${job.state.lastRunStatus ?? "unknown"}`
    : "Never";
  const delivery = job.delivery
    ? `<#${job.delivery.channelId}>${job.delivery.mentionUser ? ` (mention <@${job.delivery.mentionUser}>)` : ""}`
    : "None";

  const fields = [
    { name: "Status", value: status, inline: true },
    { name: "Schedule", value: schedule, inline: true },
    { name: "Next Run", value: nextRun, inline: false },
    { name: "Last Run", value: lastRun, inline: false },
    { name: "Payload", value: payload, inline: false },
    {
      name: "Model",
      value:
        formatJobModel(job) +
        (isAgentJob(job) ? " · applies to the session this job runs on" : ""),
      inline: false,
    },
    { name: "Delivery", value: delivery, inline: false },
  ];

  if (job.state.lastError) {
    fields.push({
      name: "Last Error",
      value: `\`\`\`${job.state.lastError.slice(0, 200)}\`\`\``,
      inline: false,
    });
  }

  if (job.state.consecutiveErrors && job.state.consecutiveErrors > 0) {
    fields.push({
      name: "Consecutive Errors",
      value: `${job.state.consecutiveErrors}`,
      inline: true,
    });
  }

  return new EmbedBuilder()
    .setTitle(`⏰ ${job.name}`)
    .setDescription(`ID: \`${job.id}\`${job.description ? `\n${job.description}` : ""}`)
    .addFields(fields)
    .setColor(job.enabled ? 0x57f287 : 0xed4245)
    .setFooter({ text: `Created ${new Date(job.createdAt).toISOString()}` });
}

// ---------------------------------------------------------------------------
// /thread
// ---------------------------------------------------------------------------

async function handleThread(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const prompt = interaction.options.getString("prompt", true).trim();
  const modelToken = interaction.options.getString("model")?.trim() || "auto";
  const file = interaction.options.getAttachment("file");
  const channel = interaction.channel;

  if (!interaction.inGuild() || !channel || channel.isThread() || channel.type !== ChannelType.GuildText) {
    await interaction.reply({ content: "Use `/thread` in a server text channel (not inside a thread or DM).", ephemeral: true });
    return;
  }

  const ids = knownModelIds();
  warmModelCache();
  const choice = resolveThreadModelChoice(modelToken, ids);
  if (!choice) {
    await interaction.reply({
      content: `Unknown model \`${modelToken}\`. Try ${modelServerList()}, \`auto\`, a family (\`opus\`, \`sonnet\`) or pick from the list.`,
      ephemeral: true,
    });
    return;
  }
  const problem = choice.kind === "server" ? serverProblem(choice.name) : undefined;
  if (problem) {
    await interaction.reply({ content: `⚠️ ${problem}`, ephemeral: true });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const user = interaction.user;
  const displayName = interaction.member && "displayName" in interaction.member
    ? (interaction.member.displayName as string)
    : user.displayName ?? user.username;

  try {
    // Slash commands carry no message to thread on, so the opener is posted
    // by the bot, attributed to the user. Mentions are inert.
    const shown = prompt.length > 1800 ? `${prompt.slice(0, 1800)}…` : prompt;
    const starter = await channel.send({
      content: `**${displayName}** (${describeThreadModelChoice(choice)}): ${shown}`,
      allowedMentions: { parse: [] },
    });
    const thread = await starter.startThread({
      name: generateThreadName(prompt, displayName),
      autoArchiveDuration: 1440,
    });
    registerBotThread(thread.id);
    setChannelConfig(thread.id, {
      guildId: interaction.guildId ?? undefined,
      settings: applyThreadModelChoice(getChannelConfig(thread.id)?.settings, choice),
    });
    markThreadForTitle({
      threadId: thread.id,
      parentId: channel.id,
      guildId: interaction.guildId,
      name: thread.name,
      ask: prompt,
    });

    let text = prompt;
    if (file) {
      const result = await saveSdkAttachments(
        starter.id,
        [{ name: file.name, url: file.url, size: file.size, contentType: file.contentType }],
        { inboxDir: sdkSessionInboxDir(thread.id, channel.id) },
      );
      const block = formatAttachmentBlock(result);
      if (block) text = `${text}\n${block}`;
    }

    await dispatchToSdkSession({
      target: thread as unknown as SdkChannelTarget,
      replyTarget: thread,
      text,
      userId: user.id,
      userName: displayName,
      sessionThreadId: thread.id,
      channelId: channel.id,
      guildId: interaction.guildId ?? undefined,
      isDM: false,
      channelName: channel.name,
      discordMessageId: starter.id,
      attachmentNames: file ? [file.name] : [],
    });

    await interaction.editReply(`Started <#${thread.id}> on ${describeThreadModelChoice(choice)}.`);
    console.log(`[bot] /thread ${thread.id} by ${user.tag} with ${JSON.stringify(choice)}`);
  } catch (err) {
    console.error("[bot] /thread failed:", err);
    await interaction
      .editReply(`Couldn't start the thread: ${err instanceof Error ? err.message : String(err)}`)
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// /fork
// ---------------------------------------------------------------------------

/**
 * Open a sibling thread that starts with a copy of this thread's conversation.
 * The original session is only read, so it can be idle or in the middle of a turn.
 */
async function handleFork(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const prompt = interaction.options.getString("prompt")?.trim() ?? "";
  const source = interaction.channel;
  const parent = source?.isThread() ? source.parent : null;

  if (!interaction.inGuild() || !source?.isThread() || parent?.type !== ChannelType.GuildText) {
    await interaction.reply({ content: "Use `/fork` inside a thread of a server text channel.", ephemeral: true });
    return;
  }
  const sourceSessionId = loadSdkSessionId(source.id);
  if (!sourceSessionId) {
    await interaction.reply({ content: "There is no conversation here to fork yet.", ephemeral: true });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const user = interaction.user;
  const displayName = interaction.member && "displayName" in interaction.member
    ? (interaction.member.displayName as string)
    : user.displayName ?? user.username;

  try {
    const origin: ForkOrigin = {
      channelId: source.id,
      parentId: parent.id,
      midTurn: isSdkSessionBusy(source.id),
    };
    // First, so that a conversation that cannot be copied leaves no empty thread.
    const provider = storedProvider(source.id) ?? PROVIDERS[0];
    const sdkSessionId = await provider.fork(sourceSessionId, sdkSessionDir(source.id, parent.id));

    // No starter message in the parent: a fork of a private thread is private
    // too, and its prompt must not show up in the channel.
    const thread = await parent.threads.create({
      name: generateThreadName(prompt || `Fork of ${source.name}`, displayName),
      autoArchiveDuration: 1440,
      type: source.type === ChannelType.PrivateThread ? ChannelType.PrivateThread : ChannelType.PublicThread,
    });
    registerBotThread(thread.id);
    const sourceConfig = getChannelConfig(source.id);
    setChannelConfig(thread.id, {
      guildId: interaction.guildId,
      // So a /clear in the channel reaches it before its first turn.
      parentId: parent.id,
      systemPrompt: sourceConfig?.systemPrompt,
      settings: forkSettings(sourceConfig?.settings, sdkSessionId, origin),
    });
    seedForkNotes(origin, { channelId: thread.id, parentId: parent.id, name: thread.name });
    await thread.members.add(user.id).catch((err) => {
      console.error(`[bot] /fork could not add ${user.id} to ${thread.id}:`, err);
    });

    const shown = prompt.length > 1700 ? `${prompt.slice(0, 1700)}…` : prompt;
    const opener = await thread.send({
      content:
        `🍴 Forked from <#${source.id}> with its conversation so far. The two are separate from here.` +
        (prompt ? `\n**${displayName}**: ${shown}` : ""),
      allowedMentions: { parse: [] },
    });

    if (prompt) {
      markThreadForTitle({
        threadId: thread.id,
        parentId: parent.id,
        guildId: interaction.guildId,
        name: thread.name,
        ask: prompt,
      });
      await dispatchToSdkSession({
        target: thread as unknown as SdkChannelTarget,
        replyTarget: thread,
        text: prompt,
        userId: user.id,
        userName: displayName,
        sessionThreadId: thread.id,
        channelId: parent.id,
        guildId: interaction.guildId,
        isDM: false,
        channelName: parent.name,
        discordMessageId: opener.id,
        attachmentNames: [],
      });
    }

    await interaction.editReply(
      `Forked into <#${thread.id}>.` +
        (origin.midTurn ? " I was still working here, so the copy stops partway through this turn." : ""),
    );
    console.log(`[bot] /fork ${source.id} -> ${thread.id} by ${user.tag}`);
  } catch (err) {
    console.error("[bot] /fork failed:", err);
    await interaction
      .editReply(`Couldn't fork this thread: ${err instanceof Error ? err.message : String(err)}`)
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// /local
// ---------------------------------------------------------------------------

/** What to expect of a server that was just turned on. */
function describeServer({ name, lean, description }: ModelServer): string {
  const tools = lean
    ? "Lean mode: shell/file tools + send_message/send_file/memory_search, no skills."
    : "Full tools.";
  if (name === LOCAL_SERVER) return `${tools} First reply after a cold load can take a few minutes.`;
  return description ? `${tools}\n-# ${description}` : tools;
}

async function handleLocal(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  const asked = interaction.options.getString("server")?.trim().toLowerCase();
  // Naming a server is asking for it.
  const mode = interaction.options.getString("mode") ?? (asked ? "on" : "status");
  const channel = interaction.channel;
  const parentId = channel && "isThread" in channel && channel.isThread() ? channel.parentId : null;
  const own = getChannelConfig(channelId);

  if (mode !== "on" && mode !== "off" && mode !== "status") {
    await interaction.reply({ content: `Unknown mode \`${mode}\`. Use on, off or status.`, ephemeral: true });
    return;
  }

  const current = resolveServerName(own?.settings, parentId ? getChannelConfig(parentId)?.settings : undefined);
  const name = (mode === "status" ? current : asked) || LOCAL_SERVER;
  // Turning it off must work even when the server is gone from the config.
  const problem = mode === "off" ? undefined : serverProblem(name);
  if (problem) {
    await interaction.reply({ content: `⚠️ ${problem} Available: ${modelServerList()}.`, ephemeral: true });
    return;
  }
  const server = mode === "off" ? undefined : getModelServer(name);
  const where = server && `\`${server.model}\` at ${serverHost(server)}`;
  const title = server && `${server.emoji} ${name === LOCAL_SERVER ? "Local model" : `\`${name}\``}`;

  if (mode === "status") {
    const inherited = !hasOwnServer(own?.settings);
    await interaction.reply({
      content: current
        ? `${title} **on** here${inherited ? " (inherited from the parent channel)" : ""} — ${where}. \`/local mode:off\` to go back to the cloud.`
        : `☁️ Local model **off** here (cloud models). \`/local mode:on\` to run on ${where}.`,
      ephemeral: true,
    });
    return;
  }

  const settings = { ...(own?.settings ?? {}) };
  // An explicit false on a thread opts it out under a local channel; on a
  // top-level channel "off" just clears the key (the default is off).
  if (server) settings[LOCAL_MODEL_SETTING] = serverSetting(name);
  else if (parentId) settings[LOCAL_MODEL_SETTING] = false;
  else delete settings[LOCAL_MODEL_SETTING];
  setChannelConfig(channelId, { guildId: interaction.guildId ?? undefined, settings });

  // A transcript cannot safely move between providers, so start fresh.
  const { stopped, idle } = await resetSdkSessionScope(channelId);
  await interaction.reply({
    content:
      (server
        ? `${title} **on** for this ${parentId ? "thread" : "channel and its threads"} — ${where}. ${describeServer(server)}`
        : `☁️ Local model **off** for this ${parentId ? "thread" : "channel"} — back to cloud models.`) +
      (stopped > 0 || idle > 0 ? `\n-# Reset ${stopped} running and ${idle} idle session(s) — context starts fresh.` : ""),
    ephemeral: false,
  });
  console.log(`[bot] Local model ${mode}${server ? ` (${name})` : ""} for channel ${channelId} by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /progress
// ---------------------------------------------------------------------------

const PROGRESS_DESCRIPTIONS: Record<ProgressMode, string> = {
  concise: "one live status line per stretch of work, collapsed into a summary",
  verbose: "every tool call with its exact command or path",
  off: "replies and the usage footer only",
};

// ---------------------------------------------------------------------------
// /cache and /effort
// ---------------------------------------------------------------------------

const TUNING_TITLE: Record<TuningKind, string> = { cache: "🧊 Cache time", effort: "🧠 Thinking effort" };

function tuningReply(kind: TuningKind, now: TuningValue, provider: AgentProvider): string {
  const text = describeTuning(kind, now, provider);
  if (!text) return `${TUNING_TITLE[kind]} has no effect here: ${provider.label} answers, and it has no such setting.`;
  return `${TUNING_TITLE[kind]} is **${text.words}** here (${text.source}).`;
}

async function handleTuning(
  interaction: import("discord.js").ChatInputCommandInteraction,
  kind: TuningKind,
  picked: string | null,
): Promise<void> {
  const { channelId, channel } = interaction;
  const parentId = channel && "isThread" in channel && channel.isThread() ? channel.parentId : null;
  const provider = plannedProvider(channelId, parentId);
  if (!picked) {
    await interaction.reply({ content: tuningReply(kind, resolveTuning(kind, channelId, parentId), provider), ephemeral: true });
    return;
  }
  if (picked !== "default" && !(TUNING[kind].values as readonly string[]).includes(picked)) {
    await interaction.reply({ content: `Unknown value \`${picked}\`. Use ${TUNING[kind].values.join(", ")} or default.`, ephemeral: true });
    return;
  }
  const everywhere = interaction.options.getString("where") === "everywhere";
  await interaction.deferReply({ ephemeral: true });
  setTuning(kind, picked === "default" ? undefined : picked, everywhere ? "everywhere" : { channelId, guildId: interaction.guildId });
  const { updated, reopened, later } = await applySdkTuning();
  const now = resolveTuning(kind, channelId, parentId);
  const lines = [tuningReply(kind, now, provider)];
  if (everywhere && now.source !== "everywhere" && now.source !== "default") lines.push("-# This place has its own setting, which wins over the one you just changed.");
  if (updated + reopened > 0) lines.push(`-# Applied to ${updated + reopened} open session(s). Each reloads its conversation once, on the next message.`);
  if (later > 0) lines.push(`-# ${later} busy session(s) keep the old setting until they next close.`);
  await interaction.editReply({ content: lines.join("\n") });
  console.log(`[bot] ${kind} set to "${picked}" (${everywhere ? "everywhere" : channelId}) by ${interaction.user.tag}`);
}

async function handleProgress(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const channelId = interaction.channelId;
  const mode = interaction.options.getString("mode");
  const existing = getChannelConfig(channelId);

  if (!mode) {
    // Same resolution as the session: this channel/thread, then its parent.
    const own = getProgressMode(existing);
    const parentId =
      interaction.channel && "parentId" in interaction.channel
        ? (interaction.channel.parentId ?? null)
        : null;
    const inherited = !own && parentId ? getProgressMode(getChannelConfig(parentId)) : undefined;
    const active = own ?? inherited ?? DEFAULT_PROGRESS_MODE;
    const source = own ? "set here" : inherited ? "inherited from the parent channel" : "default";
    await interaction.reply({
      content: `⚙️ Tool progress is **${active}** (${source}) — ${PROGRESS_DESCRIPTIONS[active]}.`,
      ephemeral: true,
    });
    return;
  }

  const settings = { ...(existing?.settings ?? {}) };
  if (mode === "default") {
    delete settings.toolProgress;
  } else if ((PROGRESS_MODES as readonly string[]).includes(mode)) {
    settings.toolProgress = mode;
  } else {
    await interaction.reply({
      content: `Unknown mode \`${mode}\`. Use concise, verbose, off, or default.`,
      ephemeral: true,
    });
    return;
  }
  setChannelConfig(channelId, { guildId: interaction.guildId ?? undefined, settings });

  const applied = (mode === "default" ? DEFAULT_PROGRESS_MODE : mode) as ProgressMode;
  await interaction.reply({
    content:
      (mode === "default"
        ? `⚙️ Tool progress override cleared here — falls back to the parent channel, else **${DEFAULT_PROGRESS_MODE}**.`
        : `⚙️ Tool progress set to **${applied}** — ${PROGRESS_DESCRIPTIONS[applied]}.`) +
      "\n-# Applies from the next turn; no restart needed.",
    ephemeral: true,
  });
  console.log(`[bot] Tool progress set to "${mode}" for channel ${channelId} by ${interaction.user.tag}`);
}

// ---------------------------------------------------------------------------
// /soul
// ---------------------------------------------------------------------------

/** Larger than any sensible personality, small enough for every prompt. */
const MAX_SOUL_BYTES = 64 * 1024;

async function downloadSoul(file: { url: string; size: number }): Promise<string> {
  if (file.size > MAX_SOUL_BYTES) throw new Error(`the file is larger than ${MAX_SOUL_BYTES / 1024} KB`);
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`the download failed (${response.status})`);
  const bytes = await response.arrayBuffer();
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("the file is not plain text");
  }
  if (!content.trim()) throw new Error("the file is empty");
  return content;
}

async function handleSoul(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const upload = interaction.options.getAttachment("file");
  const current = getSoul();
  // The whole text comes along as a file, so it can be edited and sent back.
  const copy = (name: string) => (current ? [new AttachmentBuilder(Buffer.from(current), { name })] : []);

  if (!upload) {
    const shown = current.length > 4000 ? `${current.slice(0, 4000)}\n\n_...truncated_` : current;
    const embed = new EmbedBuilder()
      .setTitle("Soul")
      .setDescription(shown || "_Empty._")
      .setFooter({ text: "To change it, edit the attached file and run /soul file:<your file>" })
      .setColor(0x5865f2);
    await interaction.reply({ embeds: [embed], files: copy("SOUL.md"), ephemeral: true });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  try {
    await setSoul(await downloadSoul(upload));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await interaction.editReply({ content: `Personality not changed: ${reason}.` });
    return;
  }
  console.log(`[bot] Personality replaced via /soul by ${interaction.user.tag}`);
  await interaction.editReply({
    content: `Personality replaced.${current ? " The previous one is attached." : ""}${sessionPromptNote()}`,
    files: copy("SOUL.previous.md"),
  });
}

async function handleLogs(
  interaction: import("discord.js").ChatInputCommandInteraction,
): Promise<void> {
  const hours = interaction.options.getInteger("hours") ?? 24;
  const all = interaction.options.getBoolean("all") ?? false;
  const rows = getRecentLogs({ sinceMs: hours * 60 * 60 * 1000, limit: 50, all });
  const embed = new EmbedBuilder()
    .setTitle(all ? "Recent events" : "Recent errors")
    .setDescription(formatLogs(rows) || `Nothing in the last ${hours} hour${hours === 1 ? "" : "s"}.`)
    .setColor(rows.some((row) => row.level === "error") ? 0xed4245 : 0x57f287);
  await interaction.reply({ embeds: [embed], ephemeral: true });
}

// ---------------------------------------------------------------------------
// ask_user answers (button / select menu)
// ---------------------------------------------------------------------------

/**
 * Resolve a pending ask_user question from a component interaction.
 * Must ack within 3s, so we update the message in a single call.
 */
async function handleQuestionAnswer(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  questionId: string,
  buttonIndex: number | null,
): Promise<void> {
  const options = getLiveQuestionOptions(questionId);
  if (!options) {
    // No live waiter: answered already, timed out, or lost to a restart.
    await interaction.reply({
      content:
        "That question is no longer waiting for an answer (already answered, timed out, or the bot restarted).",
      ephemeral: true,
    });
    return;
  }

  const index =
    buttonIndex !== null
      ? buttonIndex
      : Number.parseInt(interaction.isStringSelectMenu() ? interaction.values[0] ?? "" : "", 10);

  const answer = Number.isInteger(index)
    ? resolveQuestionByIndex(questionId, index, interaction.isButton() ? "button" : "select")
    : null;

  if (answer === null) {
    await interaction.reply({
      content: "Could not record that answer — please reply with text instead.",
      ephemeral: true,
    });
    return;
  }

  const baseEmbed = interaction.message.embeds[0];
  const updated = baseEmbed
    ? EmbedBuilder.from(baseEmbed).setFooter({
        text: `✅ Answered: ${answer}`.slice(0, 2048),
      })
    : new EmbedBuilder().setDescription(`✅ Answered: ${answer}`);

  await interaction.update({ embeds: [updated], components: [] });
}
