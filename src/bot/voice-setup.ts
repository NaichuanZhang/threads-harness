// /voice setup: the operator gives the bot the key for voice calls. In a pop-up, because
// what is typed there is not posted anywhere, and the options of a command stay on screen.

import { ComponentType, TextInputStyle, type ChatInputCommandInteraction, type ModalSubmitInteraction } from "discord.js";
import { getAppConfig } from "../shared/config.js";
import { endAllCalls, loadPackages } from "../voice/call.js";
import { bosonKey, checkKey, saveKey, savedKey } from "../voice/key.js";
import { attendAll } from "./voice.js";

export const VOICE_SETUP_ID = "voice-setup";
const KEY_FIELD = "key";
const UNCHANGED = "Nothing was changed.";

/** The key is the operator's, and so is the bill. */
async function isOperator(interaction: ChatInputCommandInteraction | ModalSubmitInteraction): Promise<boolean> {
  if (interaction.user.id === getAppConfig().discord.operatorUserId) return true;
  await interaction.reply({ content: "Only the operator of this bot can set up voice calls.", ephemeral: true });
  return false;
}

export async function openVoiceSetup(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!(await isOperator(interaction))) return;
  await interaction.showModal({
    custom_id: VOICE_SETUP_ID,
    title: "Set up voice calls",
    components: [{
      type: ComponentType.Label,
      label: "Boson API key",
      description: savedKey()
        ? "A key is saved. A new one replaces it, and an empty field removes it."
        : "Create one at boson.ai/workspace/api-key, and claim the trial credit there.",
      component: { type: ComponentType.TextInput, custom_id: KEY_FIELD, style: TextInputStyle.Short, required: false },
    }],
  });
}

export async function handleVoiceSetup(interaction: ModalSubmitInteraction): Promise<void> {
  if (!(await isOperator(interaction))) return;
  await interaction.deferReply({ ephemeral: true });
  const key = interaction.fields.getTextInputValue(KEY_FIELD).trim();
  try {
    await interaction.editReply(key ? await turnOn(key, interaction) : remove());
  } catch (err) {
    console.warn("[voice] /voice setup changed nothing:", (err as Error).message);
    await interaction.editReply(`❌ ${(err as Error).message}. ${UNCHANGED}`);
  }
}

async function turnOn(key: string, { client }: ModalSubmitInteraction): Promise<string> {
  await checkKey(key);
  saveKey(key);
  const problem = await loadPackages().then(() => undefined, (err: Error) => err.message);
  if (problem) return `⚠️ The key works and is saved, but calls will not work yet: ${problem}.`;
  attendAll(client);
  return "✅ Voice calls are on, and the key works. Join a voice channel and I come too. Others who may use me can call me with `/voice join`.";
}

function remove(): string {
  if (!savedKey()) return `No key was given. ${UNCHANGED}`;
  saveKey(undefined);
  if (bosonKey()) return "🗑️ The key is removed. The one in `.env` is used again.";
  endAllCalls();
  return "🗑️ The key is removed, and voice calls are off.";
}
