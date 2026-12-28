// ---------------------------------------------------------------------------
// /autocompact: at which share of the model's window a conversation is summarised
//
// Set and shown as a percentage, with the tokens it comes to for the model that
// answers in the place. Stored and applied like `/effort` (sdk/tuning.ts).
// ---------------------------------------------------------------------------

import { ApplicationCommandOptionType, type ChatInputCommandInteraction } from "discord.js";
import { getChannelConfig } from "../db/index.js";
import { limitInWords, shareInTokens, summaryLimit, whyNotShare } from "../sdk/compaction.js";
import { currentConversation, type Destination } from "../sdk/conversations.js";
import { applySdkTuning, type TuningResult } from "../sdk/session.js";
import { compactAtFor, LEAST_SHARE, MOST_SHARE, readShare, setTuning } from "../sdk/tuning.js";
import { fmtSize } from "../shared/format.js";
import type { Choice } from "./model-choices.js";
import { answeringHere, describeCompactSource } from "./model-show.js";

const DEFAULT = "default";
const OFFERED = [10, 20, 30, 40, 50, 60, 70, 80, 90];

interface Where {
  channelId: string;
  parentId: string | null;
}

/** No place has this id, so nothing is set there but what counts everywhere. */
const EVERYWHERE: Where = { channelId: "", parentId: null };

export const autocompactCommand = {
  name: "autocompact",
  description: "How full a conversation gets before it is summarised, in percent of the model's context window",
  options: [
    {
      name: "percent",
      description: `${LEAST_SHARE} to ${MOST_SHARE}, or default. Lower is cheaper, higher remembers more (empty = show current)`,
      type: ApplicationCommandOptionType.String,
      required: false,
      autocomplete: true,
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
} as const;

function choice(share: number, to: Destination, active: boolean): Choice {
  const tokens = shareInTokens(to, share);
  return { name: `${active ? "● " : ""}${share}%${tokens ? ` · ${tokens}` : ""}`, value: String(share) };
}

/** Shares with what they come to for the model there. Without those that it could not have. */
export function autocompactChoices(typed: string, place: Where, everywhere: boolean): Choice[] {
  const where = everywhere ? EVERYWHERE : place;
  const to = answeringHere(where.channelId, where.parentId);
  const { at } = compactAtFor(where.channelId, where.parentId);
  const query = typed.trim().replace(/%$/, "").toLowerCase();
  const own = readShare(typed);
  const shares = OFFERED.filter((share) => String(share).startsWith(query) && !whyNotShare(to, share));
  const all = own === undefined || shares.includes(own) ? shares : [own, ...shares];
  return [
    ...all.map((share) => choice(share, to, share === at)),
    ...(DEFAULT.startsWith(query) ? [{ name: "default · remove this setting", value: DEFAULT }] : []),
  ];
}

function currentText({ channelId, parentId }: Where): string[] {
  const to = answeringHere(channelId, parentId);
  const set = compactAtFor(channelId, parentId);
  const why = whyNotShare(to, set.at);
  return [
    `🗜️ A conversation here is summarised at **${limitInWords(to, set.at)}** (${describeCompactSource(set)}).`,
    ...(why ? [`-# ${why}, so this is the nearest that works.`] : []),
  ];
}

/** Is the conversation here fuller than that already? */
function overLimitText({ channelId, parentId }: Where): string[] {
  const filled = currentConversation(getChannelConfig(channelId)?.settings)?.contextTokens;
  const limit = summaryLimit(answeringHere(channelId, parentId), compactAtFor(channelId, parentId).at);
  if (!filled || limit === undefined || filled <= limit) return [];
  return [`-# This one has ${fmtSize(filled)} tokens, so it is summarised before the next reply.`];
}

const sessions = (count: number): string => `${count} open session${count === 1 ? "" : "s"}`;

function appliedText({ updated, reopened, later }: TuningResult): string[] {
  return [
    ...(updated + reopened > 0 ? [`-# Applied to ${sessions(updated + reopened)}.`] : []),
    ...(later > 0 ? [`-# ${later} busy session${later === 1 ? " keeps its" : "s keep their"} old limit until closed: after a while without messages, or with \`/stop\`.`] : []),
  ];
}

export async function handleAutocompact(interaction: ChatInputCommandInteraction): Promise<void> {
  const { channelId, channel, guildId } = interaction;
  const place: Where = { channelId, parentId: channel && "isThread" in channel && channel.isThread() ? channel.parentId : null };
  const picked = interaction.options.getString("percent")?.trim();
  if (!picked) {
    await interaction.reply({ content: currentText(place).join("\n"), ephemeral: true });
    return;
  }
  const share = readShare(picked);
  if (share === undefined && picked.toLowerCase() !== DEFAULT) {
    await interaction.reply({ content: `\`${picked.slice(0, 50)}\` is no share. Use ${LEAST_SHARE} to ${MOST_SHARE} percent, or default.`, ephemeral: true });
    return;
  }

  const everywhere = interaction.options.getString("where") === "everywhere";
  await interaction.deferReply({ ephemeral: true });
  setTuning("compactAt", share?.toString(), everywhere ? "everywhere" : { channelId, guildId });
  const applied = await applySdkTuning();
  const { source } = compactAtFor(channelId, place.parentId);
  const isHidden = everywhere && (source === "here" || source === "channel");
  const lines = [
    ...currentText(place),
    ...(isHidden ? ["-# This place has its own setting, which wins over the one you just changed."] : []),
    ...(applied.later === 0 ? overLimitText(place) : []),
    ...appliedText(applied),
  ];
  await interaction.editReply({ content: lines.join("\n") });
  console.log(`[bot] autocompact set to "${share ?? DEFAULT}" (${everywhere ? "everywhere" : channelId}) by ${interaction.user.tag}`);
}
