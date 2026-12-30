// ---------------------------------------------------------------------------
// Side questions as people ask them: `. btw` at the end of a message, a reply to
// a message of an earlier one, or `/btw`
//
// What becomes of them is in sdk/btw.ts.
// ---------------------------------------------------------------------------

import { MessageReferenceType, type ChatInputCommandInteraction, type Message } from "discord.js";
import { getSideSession, sideSessionOf, type SideSession } from "../db/side-sessions.js";
import { addWaitingCommand } from "../db/waiting.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { formatAttachmentBlock, saveSdkAttachments } from "../sdk/attachments.js";
import { newSideRun, sideFailure, sideRunOf, type SideHooks, type SideRun } from "../sdk/btw.js";
import { sourceHere, sourceOf } from "../sdk/btw-source.js";
import { sendPayloadTo } from "../sdk/channel-target.js";
import { isSdkSessionBusy, plannedAgent, refusedProvider, sdkSessionInboxDir, type SdkChannelTarget } from "../sdk/index.js";
import { refusalNote } from "../shared/access.js";
import { canFork } from "./fork.js";
import { logUserMessage, type SaidHere } from "./log-message.js";
import { parseSuffix } from "./suffix.js";

const log = createLogger("bot");
const hooks: SideHooks = { isBusy: (channelId) => isSdkSessionBusy(channelId) };

/** What is shown of a question, so that the line around it still fits. */
const MAX_SHOWN_CHARS = 1800;
const NOTHING_TO_ASK = "There is no conversation here to ask about yet. Just send your question.";

export type SideRequest =
  /** A new side question, about the conversation here or `from` an earlier one. */
  | { kind: "ask"; from?: SideSession }
  /** More for one that is there. */
  | { kind: "go-on"; side: SideSession }
  /** Not on the side: in a new thread. */
  | { kind: "fork"; from?: SideSession };

export interface ReadMessage {
  /** Without the suffix. */
  text: string;
  /** Undefined: it is for the session here, or starts one. */
  request?: SideRequest;
}

type Reference = Pick<Message, "channelId" | "reference">;

/** Is it with the agent and model server of the place? Whoever was replaced there must not get to read more. */
function isWithAgentHere({ channelId, parentId, provider, server, profile }: SideSession): boolean {
  const here = plannedAgent(channelId, parentId);
  return provider === here.provider.id && server === (here.server ?? null) && profile === (here.profile ?? null);
}

/** The side question a message replies to. */
function repliedSide({ channelId, reference }: Reference): SideSession | undefined {
  if (!reference?.messageId || reference.type === MessageReferenceType.Forward) return undefined;
  const side = sideSessionOf(reference.messageId);
  return side?.channelId === channelId && isWithAgentHere(side) ? side : undefined;
}

/** The same one, as it is now. Files take a while to arrive, and a /clear or another model can come first. */
export function stillHere(side: SideSession | undefined): SideSession | undefined {
  const now = side && getSideSession(side.id);
  return now && isWithAgentHere(now) ? now : undefined;
}

/** Whom a message in a thread or DM is for. Before there is a conversation, a suffix has nothing to act on. */
export function readMessage(message: Reference, typed: string, parentId: string | null): ReadMessage {
  const suffix = parseSuffix(typed);
  const replied = repliedSide(message);
  const text = suffix?.text ?? typed;
  if (suffix?.kind === "fork") {
    const from = replied && canFork(message.channelId, replied) ? replied : undefined;
    return canFork(message.channelId, from) ? { text, request: { kind: "fork", ...(from ? { from } : {}) } } : { text };
  }
  if (!suffix) return replied ? { text, request: { kind: "go-on", side: replied } } : { text };
  const from = replied && sourceOf(replied) ? replied : undefined;
  if (!from && !sourceHere({ channelId: message.channelId, parentId })) return { text };
  return { text, request: { kind: "ask", ...(from ? { from } : {}) } };
}

type Asked = Exclude<SideRequest, { kind: "fork" }>;

/** Who takes it, as things are now. */
function runFor(target: SdkChannelTarget, request: Asked): SideRun | undefined {
  const earlier = stillHere(request.kind === "ask" ? request.from : request.side);
  const running = request.kind === "go-on" && earlier ? sideRunOf(target, earlier, hooks) : undefined;
  if (running) return running;
  // One that ended before it had read its question starts over.
  const source = (request.kind === "ask" && earlier && sourceOf(earlier)) || sourceHere({ channelId: target.id, parentId: target.parentId });
  return source && newSideRun(target, source, hooks);
}

export interface SideInput extends SaidHere {
  target: SdkChannelTarget;
  userName: string;
}

/** Hand a side question to its agent. False when nobody takes it, and then the person has been told why. */
export async function askAside(input: SideInput, request: Asked): Promise<boolean> {
  const { target, text, userId, userName, discordMessageId } = input;
  const tell = async (content: string) => {
    const reply = discordMessageId ? { reply: { messageReference: discordMessageId, failIfNotExists: false } } : {};
    await sendPayloadTo(target, { content, ...reply }).catch((err) => log.warn("Could not answer a side question", { channelId: target.id, error: String(err) }));
    return false;
  };

  // Everything is ending. Its row stays, so the next start sees to it.
  if (isRestarting()) return true;

  // Whichever conversation it is, it is with the agent of the place.
  const refused = refusedProvider(userId, target.id, target.parentId);
  if (refused) return tell(`-# ${refusalNote(refused)}`);
  const run = runFor(target, request);
  if (!run) return tell(sideFailure("there is no conversation here any more to ask about"));
  if (discordMessageId) addWaitingCommand(discordMessageId, target.id);
  const { logSessionId } = logUserMessage(input, run.id);
  run.submit({ text, userId, userName, messageId: discordMessageId, waitingId: discordMessageId, logSessionId });
  log.info("Side question", { channelId: target.id, sideId: run.id, kind: request.kind });
  return true;
}

/** `/btw`. A command is no message to reply to, so the question is posted first. */
export async function handleBtw(interaction: ChatInputCommandInteraction): Promise<void> {
  const typed = interaction.options.getString("prompt", true).trim();
  const suffix = parseSuffix(typed);
  const prompt = suffix?.kind === "btw" ? suffix.text : typed;
  const file = interaction.options.getAttachment("file");
  // Discord does not always send a DM along.
  const channel = interaction.channel ?? (await interaction.client.channels.fetch(interaction.channelId));
  const parentId = channel?.isThread() ? channel.parentId : null;
  if (!channel?.isSendable() || !sourceHere({ channelId: channel.id, parentId })) {
    await interaction.reply({ content: NOTHING_TO_ASK, ephemeral: true });
    return;
  }
  const refused = refusedProvider(interaction.user.id, channel.id, parentId);
  if (refused) {
    await interaction.reply({ content: refusalNote(refused), ephemeral: true });
    return;
  }

  const { user, member } = interaction;
  const userName = member && "displayName" in member ? (member.displayName as string) : (user.displayName ?? user.username);
  const shown = prompt.length > MAX_SHOWN_CHARS ? `${prompt.slice(0, MAX_SHOWN_CHARS)}…` : prompt;
  await interaction.reply({ content: `» **${userName}:** ${shown}`, allowedMentions: { parse: [] } });
  const echo = await interaction.fetchReply();
  const files = file ? [{ name: file.name, url: file.url, size: file.size, contentType: file.contentType }] : [];
  const saved = files.length > 0 ? formatAttachmentBlock(await saveSdkAttachments(echo.id, files, { inboxDir: sdkSessionInboxDir(channel.id, parentId) })) : "";

  await askAside(
    {
      target: channel as unknown as SdkChannelTarget,
      text: saved ? `${prompt}\n${saved}` : prompt,
      userId: user.id,
      userName,
      sessionThreadId: channel.isThread() ? channel.id : undefined,
      channelId: channel.id,
      guildId: interaction.guildId ?? undefined,
      isDM: channel.isDMBased(),
      discordMessageId: echo.id,
    },
    { kind: "ask" },
  );
}
