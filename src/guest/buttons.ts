// ---------------------------------------------------------------------------
// Guest threads — buttons
//
// Lets a guest answer a question with one click. The buttons are posted by one
// of the operator's own programs, with customId `guest:<value>`; a click runs
// the thread's `buttonCommand` with that value. `guest-input:<value>` opens a
// text box first and passes the text along. Nothing is kept in memory, so the
// buttons still work after a restart.
// ---------------------------------------------------------------------------

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  type ButtonInteraction,
  LabelBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
} from "discord.js";
import { createLogger } from "../logging/logger.js";
import { guestThreadFor } from "../shared/access.js";
import type { GuestThread } from "../shared/config.js";
import { runGuestTool } from "./tools.js";

const log = createLogger("bot");

const PREFIX = "guest:";
const INPUT_PREFIX = "guest-input:";
const TEXT_FIELD = "text";
const TEXT_CHARS = 1000;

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

type Answer = ButtonInteraction | ModalSubmitInteraction;

async function runCommand(
  interaction: Answer,
  thread: GuestThread,
  message: Message,
  input: { value: string; text?: string },
  run: typeof runGuestTool,
): Promise<void> {
  if (busy.has(message.id)) {
    await interaction.deferUpdate();
    return;
  }
  busy.add(message.id);
  try {
    // Discord wants an answer within 3 seconds; the command may take longer.
    await interaction.deferUpdate();
    const result = await run(
      {
        name: "button",
        description: "button",
        command: thread.buttonCommand!,
        input: {
          value: { type: "string", description: "", maxLength: 100, optional: false },
          text: { type: "string", description: "", maxLength: TEXT_CHARS, optional: true },
        },
      },
      input,
      { threadId: thread.threadId, userId: interaction.user.id, messageId: message.id },
    );
    if (!result.ok) {
      log.error("Guest button command failed", result.text, { threadId: thread.threadId, userId: interaction.user.id });
      await interaction.followUp({ content: thread.notices.error, ephemeral: true });
      return;
    }
    log.info("Guest button used", { threadId: thread.threadId, userId: interaction.user.id, value: input.value });
    // A choice is final. Typed input is not: more can follow, and so can a choice.
    if (input.text === undefined) await interaction.editReply({ components: lockedRows(message, interaction.customId) });
    if (result.text) await interaction.followUp({ content: result.text, allowedMentions: { parse: [] } });
  } finally {
    busy.delete(message.id);
  }
}

function inputModal(interaction: ButtonInteraction, thread: GuestThread): ModalBuilder {
  const label = interaction.component && "label" in interaction.component ? interaction.component.label : null;
  return new ModalBuilder()
    .setCustomId(interaction.customId)
    .setTitle((label || thread.notices.inputLabel).slice(0, 45))
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(thread.notices.inputLabel)
        .setTextInputComponent(
          new TextInputBuilder().setCustomId(TEXT_FIELD).setStyle(TextInputStyle.Paragraph).setMaxLength(TEXT_CHARS).setRequired(true),
        ),
    );
}

/** The guest thread whose button or text box this is, or undefined for every other interaction. */
export function guestButtonThread(interaction: Interaction): GuestThread | undefined {
  const ours =
    (interaction.isButton() && (interaction.customId.startsWith(PREFIX) || interaction.customId.startsWith(INPUT_PREFIX))) ||
    (interaction.isModalSubmit() && interaction.customId.startsWith(INPUT_PREFIX));
  if (!ours) return undefined;
  const thread = guestThreadFor(interaction.channelId);
  return thread?.buttonCommand ? thread : undefined;
}

/**
 * Handle a guest's click or typed text. Only the listed guests count: the
 * operator's click must not pass for a guest's answer.
 */
export async function handleGuestButton(
  interaction: Answer,
  thread: GuestThread,
  run: typeof runGuestTool = runGuestTool,
): Promise<void> {
  if (!thread.userIds.includes(interaction.user.id)) {
    await interaction.reply({ content: thread.notices.notYours, ephemeral: true });
    return;
  }
  const { customId, message } = interaction;
  if (!message) return;
  if (interaction.isModalSubmit()) {
    const text = interaction.fields.getTextInputValue(TEXT_FIELD).trim();
    await runCommand(interaction, thread, message, { value: customId.slice(INPUT_PREFIX.length), text }, run);
  } else if (customId.startsWith(INPUT_PREFIX)) {
    await interaction.showModal(inputModal(interaction, thread));
  } else {
    await runCommand(interaction, thread, message, { value: customId.slice(PREFIX.length) }, run);
  }
}
