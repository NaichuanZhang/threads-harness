// The Answer button of a question form (ask_form), and the form when it is sent in.
// Anyone who may use the bot can answer, as with ask_user.

import { ComponentType, type ButtonInteraction, type ModalSubmitInteraction } from "discord.js";
import { getOpenForm } from "../agent/ask-form.js";
import { answersText, readFormAnswers, renderClosedFormCard, renderFormModal, type FormSpec } from "../agent/forms.js";
import { resolveQuestion } from "../agent/questions.js";

const NOT_WAITING = "That form is no longer waiting for an answer (already answered, timed out, or the bot restarted).";
const MAX_MESSAGE_CHARS = 2000;

export async function handleFormInteraction(interaction: ButtonInteraction | ModalSubmitInteraction, questionId: string): Promise<void> {
  const form = getOpenForm(questionId);
  if (interaction.isButton()) {
    if (form) await interaction.showModal(renderFormModal(form, questionId) as never);
    else await interaction.reply({ content: NOT_WAITING, ephemeral: true });
    return;
  }
  await takeAnswers(interaction, questionId, form);
}

async function takeAnswers(interaction: ModalSubmitInteraction, questionId: string, form: FormSpec | undefined): Promise<void> {
  const answers = form && readFormAnswers(form, interaction.fields);
  const taken = answers && resolveQuestion(questionId, answersText(answers), "form", answers) !== null;
  if (!form || !answers || !taken) {
    await interaction.reply({ ...tooLate(whatWasTyped(interaction)), ephemeral: true });
    return;
  }
  const card = renderClosedFormCard(form, `✅ Answered by ${interaction.user.displayName}`, answers);
  if (interaction.isFromMessage()) await interaction.update(card);
  else await interaction.reply({ content: "✅ Sent.", ephemeral: true });
}

/** Somebody who took too long gets their text back, instead of losing it. A long one comes as a file. */
function tooLate(typed: string) {
  if (!typed) return { content: NOT_WAITING };
  const content = `${NOT_WAITING}\nWhat you wrote, so you can send it as a message:`;
  const whole = `${content}\n\n${typed}`;
  return whole.length <= MAX_MESSAGE_CHARS
    ? { content: whole }
    : { content, files: [{ attachment: Buffer.from(typed, "utf8"), name: "what-you-wrote.txt" }] };
}

const whatWasTyped = (interaction: ModalSubmitInteraction): string =>
  [...interaction.fields.fields.values()]
    .flatMap((field) => (field.type === ComponentType.TextInput && field.value.trim() ? [field.value.trim()] : []))
    .join("\n\n");
