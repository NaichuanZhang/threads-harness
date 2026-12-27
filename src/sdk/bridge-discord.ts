// More of our own Discord tools for the bridge (bridge.ts), which has the everyday ones.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { cardSchema } from "../agent/cards.js";
import { eventSchema } from "../agent/events.js";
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

    tool(
      "pin_message",
      "Pin a message in its channel or thread, so that people find it again, or take the pin off.",
      {
        message_id: z.string().describe("The message to pin"),
        channel_id: channelParam,
        unpin: z.boolean().optional().describe("Take the pin off instead"),
      },
      async (args) => run("pin_message", { ...args, channel_id: args.channel_id ?? channelId }),
    ),

    tool(
      "create_event",
      "Create a scheduled event of this server. Everybody in the server sees it and can sign up, and Discord reminds them. Only when somebody asks for an event. Post the url it returns to show the event in the chat. To be woken up yourself use schedule_followup.",
      eventSchema.shape,
      async (args) => run("create_event", { ...args, channel_id: channelId }),
    ),
  ];
}
