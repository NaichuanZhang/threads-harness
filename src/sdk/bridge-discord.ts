// More of our own Discord tools for the bridge (bridge.ts), which has the everyday ones.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { cardSchema } from "../agent/cards.js";
import { pollSchema } from "../agent/polls.js";
import type { ConversationPlace } from "../shared/conversation-history.js";
import type { SdkBridgeOptions } from "./bridge.js";

type Run = (name: string, input: Record<string, unknown>, place?: ConversationPlace) => Promise<{ content: { type: "text"; text: string }[] }>;

const channelParam = z.string().optional().describe("Channel ID (defaults to the current channel)");

export function discordBridgeTools(options: SdkBridgeOptions, run: Run) {
  const { channelId } = options;
  return [
    tool(
      "send_card",
      "Post a laid-out message: a title, sections with a link button or picture, a gallery, details that fold away, files, link buttons. For something people come back to or that has long details, such as a report, a release or test results. Ordinary answers stay plain text. Up to 4000 characters in all.",
      { ...cardSchema.shape, channel_id: channelParam },
      async (args) => run("send_card", { ...args, channel_id: args.channel_id ?? channelId }),
    ),

    tool(
      "create_poll",
      "Post a Discord poll for people to vote in. Returns at once and does not wait for votes. For a decision you need now use ask_user. A poll cannot be changed after it is posted, and who voted for what is public.",
      { ...pollSchema.shape, channel_id: channelParam },
      async (args) =>
        run("create_poll", {
          ...args,
          channel_id: args.channel_id ?? channelId,
          asked_from: channelId,
          user_id: options.getUserId?.(),
        }, options),
    ),

    tool(
      "poll_results",
      "Read the votes of a poll, also while it is running. With end, close a poll of the bot first.",
      {
        message_id: z.string().describe("The message with the poll"),
        channel_id: channelParam,
        voters: z.boolean().optional().describe("Also list who voted for what"),
        end: z.boolean().optional().describe("End the poll now. This cannot be undone"),
        scope: z.enum(["current", "all"]).optional().describe("'all' reads a channel elsewhere. Only in the operator's own DM with the bot"),
      },
      async (args) => run("poll_results", { ...args, channel_id: args.channel_id ?? channelId }, options),
    ),
  ];
}
