// ---------------------------------------------------------------------------
// Discord tool handlers. The model-facing definitions are in sdk/bridge.ts.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from "fs";
import { formatForwardedBlock, forwardChannelLabel, snapshotsFromMessage } from "../bot/forwarded.js";
import { basename } from "path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import { registerBotThread } from "../bot/messages.js";
import { getClearCutoff } from "../db/index.js";
import {
  isGuildTextChannel,
  ensureThread,
  generateThreadName,
  sendChunked,
  MAX_THREAD_NAME_LENGTH,
} from "../shared/discord-utils.js";
import {
  createQuestion,
  setQuestionMessageId,
  getQuestion,
  waitForAnswer,
  encodeQuestionCustomId,
  encodeQuestionSelectCustomId,
  MAX_BUTTON_OPTIONS,
  MAX_SELECT_OPTIONS,
  MAX_WAIT_SECONDS,
  DEFAULT_WAIT_SECONDS,
} from "./questions.js";
import { askForm } from "./ask-form.js";
import { createPoll, pollResults } from "./polls.js";
import { channelRefusal, resolveScope, type ConversationPlace } from "../shared/conversation-history.js";
import { shortRead } from "../shared/short-read.js";
import type { CronService } from "../cron/service.js";

/** Followup scheduling delay bounds, in seconds (30s .. 24h). */
const MIN_FOLLOWUP_DELAY_SECONDS = 30;
const MAX_FOLLOWUP_DELAY_SECONDS = 86400;

// ---------------------------------------------------------------------------
// Discord client reference
// ---------------------------------------------------------------------------

// Using `any` for the Discord client and channel types intentionally — this
// module is a thin bridge and fully typing discord.js internals here adds
// complexity with no safety benefit.

/** As many as Discord returns at once. */
const MAX_HISTORY_MESSAGES = 100;

let discordClient: any = null;

export function setDiscordClient(client: any): void {
  discordClient = client;
}

export function getDiscordClient(): any {
  return discordClient;
}

// ---------------------------------------------------------------------------
// Cron service reference — lets schedule_followup create real one-shot jobs
// ---------------------------------------------------------------------------

let cronService: CronService | null = null;

export function setCronService(service: CronService): void {
  cronService = service;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Discord's max file upload size for bots (default tier: 25 MB). */
const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Tool handler
// ---------------------------------------------------------------------------

/** `place` is where the calling session lives. Reading a channel is refused without it. */
export async function handleDiscordTool(
  name: string,
  input: Record<string, unknown>,
  place?: ConversationPlace,
): Promise<string> {
  if (!discordClient) {
    return JSON.stringify({ error: "Discord client not available" });
  }

  try {
    switch (name) {
      case "send_message": {
        const channelId = input.channel_id as string;
        const text = input.text as string;
        console.log(`[agent] send_message -> channel ${channelId}`);
        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.send) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or not a text channel`,
          });
        }

        // If targeting a guild text channel, route to existing thread or create one
        let sendTarget = channel;
        let threadId: string | undefined;
        if (isGuildTextChannel(channel)) {
          const threadName = generateThreadName(text);
          sendTarget = await ensureThread(channel, threadName, "agent");
          threadId = sendTarget.id;
        }

        // Use sendChunked to automatically split messages exceeding 2000 chars
        const sent = await sendChunked(sendTarget, text);
        return JSON.stringify({
          success: true,
          message_id: sent.id,
          channel_id: threadId ?? channelId,
          ...(threadId ? { thread_id: threadId, parent_channel_id: channelId } : {}),
        });
      }

      case "send_file": {
        const channelId = input.channel_id as string;
        const filePath = input.file_path as string;
        const message = (input.message as string) || undefined;
        const customFilename = (input.filename as string) || undefined;

        console.log(
          `[agent] send_file -> channel ${channelId}, file ${filePath}`,
        );

        // Validate the file exists
        if (!existsSync(filePath)) {
          return JSON.stringify({
            error: `File not found: ${filePath}`,
          });
        }

        // Check file size
        const stats = statSync(filePath);
        const filename = customFilename || basename(filePath);

        if (stats.size > MAX_FILE_SIZE_BYTES) {
          return JSON.stringify({
            error: `File too large (${formatFileSize(stats.size)}). Discord limit is 25 MB.`,
          });
        }

        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.send) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or not a text channel`,
          });
        }

        // Enforce thread-only policy for files: if targeting a guild text
        // channel, create a thread so
        // files stay organized and don't clutter the main channel.
        let sendTarget = channel;
        let threadId: string | undefined;
        if (isGuildTextChannel(channel)) {
          const threadName = generateThreadName(
            message || filename,
            `File: ${filename}`,
          );
          sendTarget = await ensureThread(channel, threadName, "agent:send_file");
          threadId = sendTarget.id;
        }

        const attachment: { attachment: string; name?: string } = {
          attachment: filePath,
        };
        if (customFilename) {
          attachment.name = customFilename;
        }

        const sendPayload: { files: typeof attachment[]; content?: string } = {
          files: [attachment],
        };
        if (message) {
          sendPayload.content = message;
        }

        const sent = await sendTarget.send(sendPayload);
        const sentAttachment = sent.attachments?.first();

        return JSON.stringify({
          success: true,
          message_id: sent.id,
          channel_id: threadId ?? channelId,
          filename: sentAttachment?.name ?? filename,
          size: formatFileSize(stats.size),
          size_bytes: stats.size,
          ...(threadId ? { thread_id: threadId, parent_channel_id: channelId } : {}),
        });
      }

      case "add_reaction": {
        const channelId = input.channel_id as string;
        const messageId = input.message_id as string;
        const emoji = input.emoji as string;
        console.log(
          `[agent] add_reaction -> channel ${channelId}, message ${messageId}, emoji ${emoji}`,
        );
        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.messages) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or not a text channel`,
          });
        }
        const message = await channel.messages.fetch(messageId);
        await message.react(emoji);
        return JSON.stringify({
          success: true,
          channel_id: channelId,
          message_id: messageId,
          emoji,
        });
      }

      case "get_channel_history": {
        const channelId = input.channel_id as string;
        const limit = Math.min((input.limit as number) || 20, MAX_HISTORY_MESSAGES);
        console.log(
          `[agent] get_channel_history -> channel ${channelId}, limit ${limit}`,
        );
        if (!place) {
          return JSON.stringify({ error: "get_channel_history needs to know where the session lives" });
        }
        const scope = resolveScope(input.scope, place);
        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.messages) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or not a text channel`,
          });
        }
        const refusal = channelRefusal(scope, channel);
        if (refusal) return JSON.stringify({ error: refusal });
        // Another thread comes in short, unless all of it is asked for.
        const isThread = channel.isThread?.() === true;
        const isOther = isThread && channel.id !== place.channelId;
        const short = isOther && input.full !== true;
        const window = short ? MAX_HISTORY_MESSAGES : limit;
        const messages = await channel.messages.fetch({ limit: window });

        // Honour /clear: messages at or before the cutoff were explicitly
        // forgotten, here or in the channel above, and must not come back.
        // (`parentId` of anything but a thread is its category.)
        const cutoff = getClearCutoff(channel.id, isThread ? channel.parentId : null);
        const all = Array.from(messages.values()) as any[];
        const recent = cutoff
          ? all.filter((msg: any) => msg.createdTimestamp > cutoff)
          : all;
        const readable = short ? shortRead(recent, discordClient.user?.id) : recent;
        // The first prompt is in the channel above, where the thread was opened on it.
        const starter = isOther && all.length < window ? await channel.fetchStarterMessage?.().catch(() => null) : null;
        // In a forum it is one of the thread's own.
        const isNew = starter && !messages.has(starter.id) && !(cutoff && starter.createdTimestamp <= cutoff);
        const opening = isNew ? [starter] : [];
        const visible = [...readable, ...opening].slice(0, limit);

        const formatted: {
          id: string;
          author: string;
          content: string;
          timestamp: number;
        }[] = [];

        for (const msg of visible) {
          // Mirror the thread-history reader: messages with no text still
          // carry meaning via embeds/attachments (the bot sends replies that
          // way), so describe them instead of returning an empty content
          // string that reads as "said nothing".
          let content: string = msg.content || "";

          const attachmentNames = msg.attachments?.size
            ? msg.attachments
                .map((att: any) => att.name)
                .filter(Boolean)
                .join(", ")
            : "";
          if (attachmentNames) {
            content = content
              ? `${content}\n\n[Attachments: ${attachmentNames}]`
              : `[Attachments: ${attachmentNames}]`;
          }

          if (!content && msg.embeds?.length) {
            const embedText = msg.embeds
              .map((e: any) =>
                [e.title, e.description].filter(Boolean).join(" — "),
              )
              .filter(Boolean)
              .join("\n");
            content = embedText || `[Embed x${msg.embeds.length}]`;
          }

          const fwd = formatForwardedBlock(snapshotsFromMessage(msg), {
            channelLabel: forwardChannelLabel(msg),
          });
          if (fwd) content = content ? `${content}\n\n${fwd}` : fwd;

          // Truly empty (system messages, joins) — nothing to report.
          if (!content) continue;

          formatted.push({
            id: msg.id,
            author: msg.author?.tag ?? "unknown",
            content,
            timestamp: msg.createdTimestamp,
          });
        }

        const notes: string[] = [];
        if (recent.length < all.length) {
          notes.push(
            `${all.length - recent.length} message(s) hidden by /clear`,
          );
        }
        if (readable.length < recent.length) {
          notes.push(
            `${recent.length - readable.length} progress message(s) left out; full: true shows them`,
          );
        }
        const emptySkipped = visible.length - formatted.length;
        if (emptySkipped > 0) {
          notes.push(`${emptySkipped} empty message(s) skipped`);
        }

        return JSON.stringify({
          fetched: all.length,
          returned: formatted.length,
          ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
          messages: formatted,
        });
      }

      case "create_thread": {
        const channelId = input.channel_id as string;
        const threadName = (input.name as string).slice(
          0,
          MAX_THREAD_NAME_LENGTH,
        );
        const initialMessage = (input.message as string) || undefined;

        console.log(
          `[agent] create_thread -> channel ${channelId}, name "${threadName}"`,
        );

        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.threads) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or doesn't support threads`,
          });
        }

        const thread = await channel.threads.create({
          name: threadName,
          // ChannelType.PublicThread = 11
          type: 11,
        });

        // Register as bot-created thread
        registerBotThread(thread.id);

        // Send initial message if provided, using chunking for long messages
        if (initialMessage) {
          await sendChunked(thread, initialMessage);
        }

        return JSON.stringify({
          success: true,
          thread_id: thread.id,
          thread_name: thread.name,
          parent_channel_id: channelId,
        });
      }

      case "ask_user": {
        const question = (input.question as string)?.trim();
        if (!question) {
          return JSON.stringify({ error: "question is required" });
        }
        const channelId =
          (input.channel_id as string) || "";
        if (!channelId) {
          return JSON.stringify({
            error: "channel_id is required (no current conversation context)",
          });
        }
        const userId = (input.user_id as string) || null;
        const mention = input.mention !== false;
        const extraContext = (input.context as string) || undefined;

        const rawOptions = Array.isArray(input.options)
          ? (input.options as unknown[])
              .map((o) => String(o).trim())
              .filter((o) => o.length > 0)
          : [];
        if (rawOptions.length > MAX_SELECT_OPTIONS) {
          return JSON.stringify({
            error: `Too many options (${rawOptions.length}). Max is ${MAX_SELECT_OPTIONS}.`,
          });
        }
        const options = rawOptions.slice(0, MAX_SELECT_OPTIONS);

        const waitSeconds = Math.max(
          1,
          Math.min(
            Math.round((input.wait_seconds as number) || DEFAULT_WAIT_SECONDS),
            MAX_WAIT_SECONDS,
          ),
        );

        const channel: any = await discordClient.channels.fetch(channelId);
        if (!channel || !channel.send) {
          return JSON.stringify({
            error: `Channel ${channelId} not found or not a text channel`,
          });
        }

        const record = createQuestion({
          channelId,
          userId,
          question,
          options,
        });

        console.log(
          `[agent] ask_user -> channel ${channelId}, question ${record.id}, options ${options.length}, wait ${waitSeconds}s`,
        );

        const embed = new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle("❓ Question")
          .setDescription(question);
        if (extraContext) {
          embed.addFields({ name: "Context", value: extraContext.slice(0, 1024) });
        }
        embed.setFooter({
          text: options.length
            ? `Pick an option or just reply · waiting up to ${waitSeconds}s`
            : `Reply in this channel to answer · waiting up to ${waitSeconds}s`,
        });

        // Buttons take one answer, so picking several needs the menu.
        const multiple = input.multiple === true && options.length > 1;
        const components: any[] = [];
        if (options.length > 0 && options.length <= MAX_BUTTON_OPTIONS && !multiple) {
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            options.map((opt, i) =>
              new ButtonBuilder()
                .setCustomId(encodeQuestionCustomId(record.id, i))
                .setLabel(opt.slice(0, 80))
                .setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
            ),
          );
          components.push(row);
        } else if (options.length > 0) {
          const menu = new StringSelectMenuBuilder()
            .setCustomId(encodeQuestionSelectCustomId(record.id))
            .setPlaceholder(multiple ? "Choose one or more" : "Choose an answer")
            .setMaxValues(multiple ? options.length : 1)
            .addOptions(
              options.map((opt, i) => ({
                label: opt.slice(0, 100),
                value: String(i),
              })),
            );
          components.push(
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
          );
        }

        const sent = await channel.send({
          // Plain-text mention is what actually triggers a Discord
          // notification — mentions inside embeds do not ping.
          content: mention && userId ? `<@${userId}>` : undefined,
          embeds: [embed],
          components,
          allowedMentions: { users: userId ? [userId] : [] },
        });
        setQuestionMessageId(record.id, sent.id);

        const result = await waitForAnswer(record, waitSeconds, (input.asked_from as string) ?? channelId);

        if (result) {
          return JSON.stringify({
            answered: true,
            question_id: record.id,
            answer: result.answer,
            answer_source: result.source,
            channel_id: channelId,
          });
        }

        // Nobody answered — disable the controls so a stale click can't confuse the user.
        const cancelled = getQuestion(record.id)?.status === "cancelled";
        try {
          const closedEmbed = EmbedBuilder.from(embed).setFooter({
            text: cancelled ? "⏹️ Cancelled" : "⏳ Timed out — no answer received",
          });
          await sent.edit({ embeds: [closedEmbed], components: [] });
        } catch {
          // Non-fatal: the message may have been deleted.
        }

        return JSON.stringify({
          answered: false,
          status: cancelled ? "cancelled" : "timeout",
          question_id: record.id,
          channel_id: channelId,
          note: cancelled
            ? "This question was cancelled. Stop and wait for the next message."
            : `No answer within ${waitSeconds}s. Do NOT keep waiting — either proceed with a stated default assumption or tell the user you'll wait for their reply.`,
        });
      }

      case "ask_form":
        return JSON.stringify(await askForm(discordClient, input));

      case "create_poll":
        if (!place) return JSON.stringify({ error: "create_poll needs to know where the session lives" });
        return JSON.stringify(await createPoll(discordClient, cronService, input, place));

      case "poll_results":
        if (!place) return JSON.stringify({ error: "poll_results needs to know where the session lives" });
        return JSON.stringify(await pollResults(discordClient, cronService, input, place));

      case "schedule_followup": {
        if (!cronService) {
          return JSON.stringify({ error: "Cron service not available" });
        }
        const channelId = input.channel_id as string;
        if (!channelId) {
          return JSON.stringify({
            error: "channel_id is required (no current conversation context)",
          });
        }
        const instructions = (input.instructions as string)?.trim();
        if (!instructions) {
          return JSON.stringify({ error: "instructions is required" });
        }

        const rawDelay = Number(input.delay_seconds);
        const safeDelay = Number.isFinite(rawDelay) ? rawDelay : MIN_FOLLOWUP_DELAY_SECONDS;
        const delaySeconds = Math.min(
          Math.max(Math.round(safeDelay), MIN_FOLLOWUP_DELAY_SECONDS),
          MAX_FOLLOWUP_DELAY_SECONDS,
        );
        const timestamp = Date.now() + delaySeconds * 1000;

        const job = cronService.add({
          name: `followup: ${instructions.slice(0, 60)}`,
          enabled: true,
          deleteAfterRun: true,
          schedule: { type: "at", timestamp },
          payload: { kind: "agentTurn", message: instructions },
          delivery: { channelId, mentionUser: input.user_id as string | undefined },
        });

        console.log(
          `[agent] schedule_followup -> job ${job.id}, channel ${channelId}, in ${delaySeconds}s`,
        );

        return JSON.stringify({
          success: true,
          job_id: job.id,
          channel_id: channelId,
          delay_seconds: delaySeconds,
          runs_at: new Date(timestamp).toISOString(),
        });
      }

      default:
        return JSON.stringify({ error: `Unknown discord tool: ${name}` });
    }
  } catch (err: unknown) {
    const errorMessage =
      err instanceof Error ? err.message : "Unknown error";
    console.error(`[agent] Discord tool "${name}" failed:`, errorMessage);
    return JSON.stringify({ error: errorMessage });
  }
}
