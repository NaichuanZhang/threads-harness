// ---------------------------------------------------------------------------
// Guest threads — buttons
//
// Lets a guest answer a question with one click. The buttons are posted by one
// of the operator's own programs, with customId `guest:<value>`; a click runs
// the thread's `buttonCommand` with that value. Nothing is kept in memory, so
// the buttons still work after a restart.
// ---------------------------------------------------------------------------

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  type ButtonInteraction,
  type Interaction,
  type Message,
} from "discord.js";
import { createLogger } from "../logging/logger.js";
import { guestThreadFor } from "../shared/access.js";
import type { GuestThread } from "../shared/config.js";
import { runGuestTool } from "./tools.js";

const log = createLogger("bot");

const PREFIX = "guest:";

/** Messages whose click is being handled, so a double click runs once. */
const busy = new Set<string>();

/** The message's buttons, all disabled, with the chosen one highlighted. */
export function lockedRows(message: Pick<Message, "components">, chosenId: string): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (const row of message.components) {
    if (row.type !== ComponentType.ActionRow) continue;
    const buttons = row.components.flatMap((c) =>
      c.type === ComponentType.Button && c.customId
        ? [
            new ButtonBuilder()
              .setCustomId(c.customId)
              .setLabel(c.label ?? "…")
              .setStyle(c.customId === chosenId ? ButtonStyle.Success : ButtonStyle.Secondary)
              .setDisabled(true),
          ]
        : [],
    );
    if (buttons.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
  }
  return rows;
}

async function click(interaction: ButtonInteraction, thread: GuestThread, command: string[], run: typeof runGuestTool): Promise<void> {
  const { message, user, customId } = interaction;
  if (busy.has(message.id)) {
    await interaction.deferUpdate();
    return;
  }
  busy.add(message.id);
  try {
    // Discord wants an answer within 3 seconds; the command may take longer.
    await interaction.deferUpdate();
    const result = await run(
      { name: "button", description: "button", command, input: { value: { type: "string", description: "", maxLength: 100, optional: false } } },
      { value: customId.slice(PREFIX.length) },
      { threadId: thread.threadId, userId: user.id, messageId: message.id },
    );
    if (!result.ok) {
      log.error("Guest button command failed", result.text, { threadId: thread.threadId, userId: user.id });
      await interaction.followUp({ content: thread.notices.error, ephemeral: true });
      return;
    }
    log.info("Guest button clicked", { threadId: thread.threadId, userId: user.id, value: customId.slice(PREFIX.length) });
    await interaction.editReply({ components: lockedRows(message, customId) });
    if (result.text) await interaction.followUp({ content: result.text, allowedMentions: { parse: [] } });
  } finally {
    busy.delete(message.id);
  }
}

/** The guest thread whose button this is, or undefined for every other interaction. */
export function guestButtonThread(interaction: Interaction): GuestThread | undefined {
  if (!interaction.isButton() || !interaction.customId.startsWith(PREFIX)) return undefined;
  const thread = guestThreadFor(interaction.channelId);
  return thread?.buttonCommand ? thread : undefined;
}

/**
 * Handle a click on a guest button. Only the listed guests may click: the
 * operator's click must not count as a guest's answer.
 */
export async function handleGuestButton(
  interaction: ButtonInteraction,
  thread: GuestThread,
  run: typeof runGuestTool = runGuestTool,
): Promise<void> {
  if (!thread.userIds.includes(interaction.user.id)) {
    await interaction.reply({ content: thread.notices.notYours, ephemeral: true });
    return;
  }
  await click(interaction, thread, thread.buttonCommand!, run);
}
