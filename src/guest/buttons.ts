// ---------------------------------------------------------------------------
// Guest threads — buttons and menus
//
// Lets a guest answer a question with one click. The buttons are posted by one
// of the operator's own programs, with customId `guest:<value>`; a click runs
// the thread's `buttonCommand` with that value. `guest-input:<value>` opens a
// text box first and passes the text along. `guest-select:<value>` is a menu:
// what is picked goes to the same command and can be changed until a button is
// clicked. Nothing is kept in memory, so all of it still works after a restart.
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
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import { createLogger } from "../logging/logger.js";
import { guestThreadFor } from "../shared/access.js";
import type { GuestThread } from "../shared/config.js";
import { runGuestTool } from "./tools.js";

const log = createLogger("bot");

const PREFIX = "guest:";
const INPUT_PREFIX = "guest-input:";
const SELECT_PREFIX = "guest-select:";
const TEXT_FIELD = "text";
const TEXT_CHARS = 1000;
/** Discord's limits: 25 options with values of 100 characters, one per line here. */
const PICKED_CHARS = 25 * 101;

/** The last job per message that is still being handled. It says whether the message is locked now. */
const busy = new Map<string, Promise<boolean>>();

type LockedRow = ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>;

/** The message's menus and buttons, all disabled, with the chosen button highlighted. */
export function lockedRows(message: Pick<Message, "components">, chosenId: string): LockedRow[] {
  const rows: LockedRow[] = [];
  for (const row of message.components) {
    if (row.type !== ComponentType.ActionRow) continue;
    const menu = row.components.find((c) => c.type === ComponentType.StringSelect);
    if (menu) {
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(StringSelectMenuBuilder.from(menu).setDisabled(true)));
      continue;
    }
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

type Answer = ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction;
type Input = { value: string; text?: string; picked?: string };

async function runCommand(
  interaction: Answer,
  thread: GuestThread,
  message: Message,
  input: Input,
  run: typeof runGuestTool,
): Promise<void> {
  const before = busy.get(message.id);
  // A click while something runs is a double click, or came before the guest saw
  // what their last pick changed. A new pick is neither: it waits its turn,
  // and is dropped when what it waited for was the final click.
  if (before && input.picked === undefined) {
    await interaction.deferUpdate();
    return;
  }
  // Discord wants an answer within 3 seconds; the command may take longer.
  const deferred = interaction.deferUpdate();
  const job = Promise.allSettled([before, deferred]).then(async ([earlier]) => {
    if (earlier.status === "fulfilled" && earlier.value) return true;
    await deferred;
    return answer(interaction, thread, message, input, run);
  });
  busy.set(message.id, job);
  try {
    await job;
  } finally {
    if (busy.get(message.id) === job) busy.delete(message.id);
  }
}

/** Run the command and show what came of it. Returns whether the message is locked now. */
async function answer(
  interaction: Answer,
  thread: GuestThread,
  message: Message,
  input: Input,
  run: typeof runGuestTool,
): Promise<boolean> {
  const result = await run(
    {
      name: "button",
      description: "button",
      command: thread.buttonCommand!,
      input: {
        value: { type: "string", description: "", maxLength: 100, optional: false },
        text: { type: "string", description: "", maxLength: TEXT_CHARS, optional: true },
        picked: { type: "string", description: "", maxLength: PICKED_CHARS, optional: true },
      },
    },
    input,
    { threadId: thread.threadId, userId: interaction.user.id, messageId: message.id },
  );
  if (!result.ok) {
    log.error("Guest button command failed", result.text, { threadId: thread.threadId, userId: interaction.user.id });
    await interaction.followUp({ content: thread.notices.error, ephemeral: true });
    return false;
  }
  log.info("Guest button used", { threadId: thread.threadId, userId: interaction.user.id, value: input.value });
  // A click is final. Typed text and picks are not: more can follow, and so can a click.
  const final = input.text === undefined && input.picked === undefined;
  if (final) await interaction.editReply({ components: lockedRows(message, interaction.customId) });
  if (result.text) {
    try {
      await interaction.followUp({ content: result.text, allowedMentions: { parse: [] } });
    } catch (err) {
      // The command has run, so a click stays final without its reply.
      log.error("Could not post a guest button's reply", err, { threadId: thread.threadId, userId: interaction.user.id });
    }
  }
  return final;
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

/** The guest thread whose button, menu or text box this is, or undefined for every other interaction. */
export function guestButtonThread(interaction: Interaction): GuestThread | undefined {
  const ours =
    (interaction.isButton() && (interaction.customId.startsWith(PREFIX) || interaction.customId.startsWith(INPUT_PREFIX))) ||
    (interaction.isStringSelectMenu() && interaction.customId.startsWith(SELECT_PREFIX)) ||
    (interaction.isModalSubmit() && interaction.customId.startsWith(INPUT_PREFIX));
  if (!ours) return undefined;
  const thread = guestThreadFor(interaction.channelId);
  return thread?.buttonCommand ? thread : undefined;
}

/**
 * Handle a guest's click, pick or typed text. Only the listed guests count: the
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
  } else if (interaction.isStringSelectMenu()) {
    const picked = interaction.values.join("\n");
    await runCommand(interaction, thread, message, { value: customId.slice(SELECT_PREFIX.length), picked }, run);
  } else if (customId.startsWith(INPUT_PREFIX)) {
    await interaction.showModal(inputModal(interaction, thread));
  } else {
    await runCommand(interaction, thread, message, { value: customId.slice(PREFIX.length) }, run);
  }
}
