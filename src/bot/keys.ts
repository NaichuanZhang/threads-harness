// ---------------------------------------------------------------------------
// /keys, and the card of an agent that needs a key (agent/ask-key.ts)
//
// For the operator only: the keys are theirs, and so is the bill. Values are typed into a
// pop-up, because that is posted nowhere, and are never shown again.
// ---------------------------------------------------------------------------

import { ApplicationCommandOptionType, ComponentType, TextInputStyle, type APIModalInteractionResponseCallbackData, type ButtonInteraction, type ChatInputCommandInteraction, type Interaction, type ModalSubmitInteraction } from "discord.js";
import { DECLINED, GIVEN, KEY_PREFIX } from "../agent/ask-key.js";
import { answerLate, getQuestion, resolveQuestion, settleKey } from "../agent/questions.js";
import { allKeys, handOut, nameProblem, removeKey, saveKey, valueFrom } from "../keys/box.js";
import { findKeys } from "../keys/found.js";
import { getClearCutoff } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { applySdkKeys } from "../sdk/index.js";
import { submitUnasked, type Target } from "../sdk/unasked-turn.js";
import { guestThreadFor } from "../shared/access.js";
import { getAppConfig, profileAt } from "../shared/config.js";
import { code, few, plain } from "./plugin-text.js";

const log = createLogger("bot");

const FIELD = "value";
const MOST_LISTED = 15;
const NO_WALL = "Agents run as the bot's user, so one that goes looking can still find it.";

const nameOption = (description: string) => ({ name: "name", description, type: ApplicationCommandOptionType.String, required: true, autocomplete: true, maxLength: 64 }) as const;

export const keysCommand = {
  name: "keys",
  description: "API keys: what there is, what is missing, and a place for new ones",
  options: [
    { name: "list", description: "The keys this bot and its agents have, by name, and what is missing", type: ApplicationCommandOptionType.Subcommand },
    {
      name: "set",
      description: "Add a key or replace one. You type it into a pop-up",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        nameOption("The variable that programs read, such as OPENAI_API_KEY"),
        {
          name: "for",
          description: "Who gets it. Default: agents",
          type: ApplicationCommandOptionType.String,
          choices: [{ name: "agents: their programs have it as a variable", value: "agents" }, { name: "only the bot, such as for a model server", value: "bot" }],
        },
      ],
    },
    { name: "remove", description: "Delete a key", type: ApplicationCommandOptionType.Subcommand, options: [nameOption("Which one")] },
  ],
} as const;

async function refuse(interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction): Promise<boolean> {
  if (interaction.user.id === getAppConfig().discord.operatorUserId) return false;
  await interaction.reply({ content: "Keys are for the operator of this bot.", ephemeral: true });
  return true;
}

const failed = (err: unknown): string => `❌ ${plain((err as Error).message.slice(0, 900))}. Nothing was changed.`;

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

export async function handleKeys(interaction: ChatInputCommandInteraction): Promise<void> {
  if (await refuse(interaction)) return;
  const say = (content: string) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
  const what = interaction.options.getSubcommand();
  try {
    if (what === "list") return void (await say(listText()));
    const name = interaction.options.getString("name", true).trim().toUpperCase();
    if (what === "remove") return void (await say(await remove(name)));
    const problem = nameProblem(name);
    if (problem) return void (await say(`❌ ${plain(problem)}.`));
    await interaction.showModal(popUp(name, `new:${name}:${interaction.options.getString("for") ?? "same"}`, allKeys()[name] ? "Empty keeps the one that is there" : undefined));
  } catch (err) {
    await say(failed(err));
  }
}

const popUp = (name: string, id: string, hint?: string): APIModalInteractionResponseCallbackData => ({
  custom_id: `${KEY_PREFIX}${id}`,
  title: "Enter a key",
  components: [{
    type: ComponentType.Label,
    label: name.slice(0, 45),
    description: hint ?? "It is saved on the bot's machine and never shown again",
    component: { type: ComponentType.TextInput, custom_id: FIELD, style: TextInputStyle.Paragraph, required: hint === undefined, max_length: 4000 },
  }],
});

async function remove(name: string): Promise<string> {
  if (!removeKey(name)) return `There is no key ${code(name)} in the box. Those in \`.env\` or in files are removed there.`;
  log.info("Key removed", { name });
  const rest = findKeys().env.includes(name) ? " The one in `.env` counts again." : "";
  return `🗑️ ${code(name)} is deleted here.${rest} Agents at work keep it until their next message. Where it was stolen, only deleting it at the service helps.`;
}

const line = (title: string, names: readonly string[], more = ""): string[] => (names.length > 0 ? [`**${title}** ${few(names, MOST_LISTED)}${more}`] : []);

/** Names and places, never a value. */
export function listText(): string {
  const all = Object.entries(allKeys()).sort(([a], [b]) => a.localeCompare(b));
  const box = all.filter(([name]) => !nameProblem(name));
  const { env, plugins, files, signIns, missing } = findKeys();
  const both = env.filter((name) => Object.hasOwn(allKeys(), name));
  const text = [
    ...line("Missing:", missing.map(({ name, by }) => `${code(name)} (${plain(by)})`), ". `/keys set` adds one, `/plugins show` those of a plugin."),
    ...line("Agents have:", box.filter(([, { agents }]) => agents).map(([name]) => code(name))),
    ...line("Only the bot has:", box.filter(([, { agents }]) => !agents).map(([name]) => code(name)), `. ${NO_WALL}`),
    ...line("Not used, because of what their name means to the bot:", all.filter(([name]) => nameProblem(name)).map(([name]) => code(name))),
    ...line("In .env, and agents have them too:", env.filter((name) => !both.includes(name)).map(code)),
    ...line("In .env as well, where they do not count:", both.map(code)),
    ...line("Of plugins:", plugins.map(({ name, keys }) => `${plain(name)}: ${keys.map(plain).join(", ")}`)),
    ...line("Files in skills that look like keys:", files.map(code)),
    ...line("Signed in on this machine:", signIns),
  ];
  const said = text.length > 0 ? text.join("\n") : "There are no keys yet. `/keys set` adds one, and an agent that needs one asks for it.";
  return said.length <= 1950 ? said : `${said.slice(0, 1900)}…\nThe list is too long to show all of it.`;
}

/** For `/keys set|remove name:`. */
export function keyChoices(userId: string, typed: string, sub: string): { name: string; value: string }[] {
  if (userId !== getAppConfig().discord.operatorUserId) return [];
  try {
    const names = [...(sub === "set" ? findKeys().missing.map(({ name }) => name) : []), ...Object.keys(allKeys()).sort()].filter((name) => sub === "remove" || !nameProblem(name));
    return [...new Set(names)].filter((name) => name.includes(typed.trim().toUpperCase())).slice(0, 25).map((name) => ({ name, value: name }));
  } catch {
    return []; // the command says why
  }
}

// ---------------------------------------------------------------------------
// The buttons and the pop-up
// ---------------------------------------------------------------------------

type Click = ButtonInteraction | ModalSubmitInteraction;

export function keyClick(interaction: Interaction): Click | undefined {
  return (interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith(KEY_PREFIX) ? interaction : undefined;
}

export async function handleKeyClick(click: Click): Promise<void> {
  if (await refuse(click)) return;
  const [what = "", name = "", more = ""] = click.customId.slice(KEY_PREFIX.length).split(":");
  if (click.isButton()) {
    if (what === "ask") return void (await click.showModal(popUp(name, `give:${name}:${more}`, hasKey(name) ? "There is one by now. Empty keeps it, and the work goes on" : undefined)));
    resolveQuestion(more, DECLINED, "button");
    return void (await click.update(settled(click, "Not now")));
  }
  if (what === "give") await take(click, name, more);
  else await change(click, name, more);
}

function hasKey(name: string): boolean {
  try {
    return allKeys()[name] !== undefined;
  } catch {
    return false; // it is said when the pop-up is sent in
  }
}

/** The card as it is, without its buttons. */
function settled({ message }: Click, footer: string) {
  const [embed] = message?.embeds ?? [];
  return { embeds: embed ? [{ ...embed.toJSON(), footer: { text: footer } }] : [], components: [] };
}

/** From /keys set. */
async function change(click: ModalSubmitInteraction, name: string, who: string): Promise<void> {
  await click.deferReply({ ephemeral: true });
  try {
    const known = allKeys()[name];
    const agents = who === "same" ? (known?.agents ?? true) : who === "agents";
    const typed = click.fields.getTextInputValue(FIELD).trim();
    if (typed || !known) saveKey(name, valueFrom(name, typed), agents);
    else handOut(name, agents);
    log.info("Key saved", { name, agents });
    await applySdkKeys();
    if (agents) settleKey(name, GIVEN);
    const inEnv = findKeys().env.includes(name) ? " The one of this name in `.env` does not count any more." : "";
    await click.editReply(`✅ ${code(name)} is saved. ${agents ? `Agents have it as \`$${name}\`: Claude at once, Codex from the next message on.` : `Agents are not given it. ${NO_WALL}`}${inEnv}`);
  } catch (err) {
    await click.editReply(failed(err));
  }
}

/** From an agent's card. Everybody who waits for this key goes on, and the one that gave up here is told. */
async function take(click: ModalSubmitInteraction, name: string, questionId: string): Promise<void> {
  await click.deferUpdate();
  try {
    const typed = click.fields.getTextInputValue(FIELD).trim();
    if (typed || !allKeys()[name]) saveKey(name, valueFrom(name, typed), true);
    else handOut(name, true);
  } catch (err) {
    return void (await click.followUp({ content: failed(err), ephemeral: true }));
  }
  log.info("Key given to an agent that asked", { name, channelId: click.channelId });
  await applySdkKeys(); // first, so that it is there when the agent reads that it is
  settleKey(name, GIVEN);
  const askedAt = getQuestion(questionId)?.created_at ?? 0;
  const isLate = answerLate(questionId, GIVEN, "form");
  await click.editReply(settled(click, "✅ Given")).catch((err: unknown) => log.warn("Could not change the card for a key", { error: String(err) }));
  if (isLate) goOn(click, name, askedAt);
}

function goOn({ channel, user }: ModalSubmitInteraction, name: string, askedAt: number): void {
  if (!channel?.isSendable()) return;
  const parentId = channel.isThread() ? channel.parentId : null;
  // Since then the conversation was cleared, or others read along or answer there.
  if (askedAt < (getClearCutoff(channel.id, parentId) ?? 0) || profileAt(channel.id, parentId) || guestThreadFor(channel.id) || guestThreadFor(parentId)) return;
  submitUnasked(channel as unknown as Target, {
    text: `${name} is in your environment now, as $${name}: the operator has just entered it. Go on with what needed it. If that is done or no longer wanted, say so in one line.`,
    userId: user.id,
    userName: "key box",
    channelName: "name" in channel && channel.name ? channel.name : "DM",
  });
}
