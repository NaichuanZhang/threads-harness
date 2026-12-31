// ---------------------------------------------------------------------------
// /plugins: what they are, whether they are on, where, and with which settings
//
// For the operator only. A plugin's programs run as the bot's user, and its keys are the
// operator's. What a plugin says about itself is somebody else's text and is shown as text.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
  ApplicationCommandOptionType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  TextInputStyle,
  type AnySelectMenuInteraction,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type ModalSubmitInteraction,
} from "discord.js";
import { createLogger } from "../logging/logger.js";
import { readPlugin, type Plugin, type Setting } from "../plugins/manifest.js";
import { covers, findPlugins, runsOf, type Found } from "../plugins/service.js";
import { isGiven, missingSettings, valueFrom, valueOf } from "../plugins/settings.js";
import { change, EVERYWHERE, forget, keyOf, labelOf, readKeys, writeKeys, type PluginId, type Value } from "../plugins/store.js";
import { profileAt } from "../shared/config.js";
import { checkButtons, checkLines, isWakeButton, noteChanged, noteRemoved, wakeClick } from "./plugin-check.js";
import { mayDecide } from "./skill-offers.js";

const log = createLogger("plugins");

const PREFIX = "plugin:";
/** Discord takes five fields in a pop-up. */
const FIELDS = 5;
const MOST_PLACES = 25;
const NAMED_PLACES = 5;
/** What Discord takes, with some room. */
const MOST_CHARS = 1950;
const MOST_NOTE = 1000;
const PLACE_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildVoice, ChannelType.PublicThread, ChannelType.PrivateThread];

const nameOption = { name: "name", description: "Which one", type: ApplicationCommandOptionType.String, required: true, autocomplete: true } as const;

export const pluginsCommand = {
  name: "plugins",
  description: "Tools and skills in one package: switch them on, say where, give them their settings",
  options: [
    { name: "list", description: "All plugins and what is wrong with one that does nothing", type: ApplicationCommandOptionType.Subcommand },
    { name: "show", description: "One plugin: what it brings, on or off, places, settings", type: ApplicationCommandOptionType.Subcommand, options: [nameOption] },
    {
      name: "add",
      description: "Use a plugin from a folder on the bot's machine, for example one you are writing",
      type: ApplicationCommandOptionType.Subcommand,
      options: [{ name: "folder", description: "The full path of the folder with plugin.json", type: ApplicationCommandOptionType.String, required: true }],
    },
    { name: "remove", description: "Take away a plugin you added, with its keys", type: ApplicationCommandOptionType.Subcommand, options: [nameOption] },
  ],
} as const;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Text of a stranger: no link, no mention, no formatting. */
const plain = (text: string): string => text.replace(/\s+/g, " ").replace(/[\\*_~`|>[\]()#@<:-]/g, (sign) => `\\${sign}`);

/** A broken one goes by the name of its folder. */
export const nameOf = ({ dir, plugin }: Found): string => plugin?.name ?? path.basename(dir);

function stateOf({ entry, plugin, problem, yields }: Found): string {
  if (!entry.on) return plugin ? "⚪ off" : `⚪ off, and cannot be used: ${plain(problem ?? "")}`;
  if (problem) return `⚠️ on, but not used: ${plain(problem)}`;
  return yields ? `🟢 on, but not for ${placesOf(yields)}, where another ${plain(plugin?.name ?? "")} is` : "🟢 on";
}

function placesOf(places: readonly string[]): string {
  if (places.length === 0) return "nowhere yet";
  if (places.includes(EVERYWHERE)) return "everywhere, except where an agent has a profile";
  const more = places.length - NAMED_PLACES;
  return places.slice(0, NAMED_PLACES).map((id) => `<#${id}>`).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

export function listText(found: readonly Found[]): string {
  if (found.length === 0) return "There are no plugins. `/plugins add` takes one from a folder on the bot's machine.";
  const lines = found.map((one) => `**${plain(nameOf(one))}** (${labelOf(one.id)}) ${stateOf(one)}${one.entry.on && !one.problem ? `, ${placesOf(one.entry.places)}` : ""}\n-# ${plain(one.plugin?.description ?? one.problem ?? "")}`);
  return fitting(["**Plugins.** `/plugins show` has the buttons.", ...lines]);
}

/** As many lines as a message takes, and how many are missing. */
function fitting(lines: string[], most = MOST_CHARS - 20): string {
  const kept = lines.reduce<string[]>((all, line) => ([...all, line].join("\n").length <= most ? [...all, line] : all), []);
  return kept.length === lines.length ? lines.join("\n") : [...kept, `-# … and ${lines.length - kept.length} more`].join("\n");
}

/** The value that programs get. */
function settingLine(name: string, setting: Setting, given: Record<string, Value>, keys: Record<string, string>): string {
  const value = valueOf(name, setting, given, keys);
  const text = value === undefined ? (setting.required ? "**missing**" : "not set") : setting.sensitive ? "saved" : plain(String(value).slice(0, 80));
  return `${plain(setting.title)}: ${text}${value === undefined || isGiven(name, setting, given, keys) ? "" : " (usual)"}`;
}

function failure(id: PluginId): string[] {
  const { last, failed } = runsOf(id);
  const at = (time: number) => `<t:${Math.floor(time / 1000)}:R>`;
  return [
    ...(last ? [`Last run: \`${last.tool}\` ${at(last.at)}, ${last.ok ? "fine" : "it failed"}`] : []),
    ...(failed ? [`${failed === last ? "It said" : `Last failure, \`${failed.tool}\` ${at(failed.at)}`}: ${plain(failed.text.slice(-300))}`] : []),
  ];
}

/** When they cannot be read, the plugin has that as its problem. */
function savedKeys(id: PluginId): Record<string, string> {
  try {
    return readKeys(id);
  } catch {
    return {};
  }
}

/** `whole`: what just happened. It is there whatever else there is no room for. */
export function showText(one: Found, whole = ""): string {
  const note = whole.slice(0, MOST_NOTE);
  const { id, dir, entry, plugin } = one;
  const from = labelOf(id) === "official" ? "Comes with Threads Harness." : `From \`${dir.replace(/`/g, "")}\` on the bot's machine. **Nobody has reviewed it.** It runs as the bot's user and can read every key of the bot.`;
  const room = MOST_CHARS - 20 - note.length;
  if (!plugin) return fitting([`**${plain(nameOf(one))}** ${stateOf(one)}`, from], room) + note;
  const settings = Object.entries(plugin.settings).map(([name, setting]) => settingLine(name, setting, entry.settings, savedKeys(id)));
  return fitting([
    `**${plain(plugin.name)}** ${plain(plugin.version)} · ${stateOf(one)}`,
    plain(plugin.description),
    from,
    ...(plugin.tools.length > 0 ? [`**Tools:** ${plugin.tools.map(({ name }) => `\`${name}\``).join(", ")}`] : []),
    ...(plugin.skills.length > 0 ? [`**Skills:** ${plugin.skills.map(({ name }) => `\`${name}\``).join(", ")}`] : []),
    `**Where:** ${placesOf(entry.places)}`,
    ...(settings.length > 0 ? [`**Settings:** ${settings.join(" · ")}`] : []),
    ...checkLines(one, plain),
    ...failure(id),
  ], room) + note;
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

const buttonFor = (key: string) => (what: string, label: string, style: ButtonStyle.Primary | ButtonStyle.Secondary = ButtonStyle.Secondary) =>
  ({ type: ComponentType.Button as const, custom_id: `${PREFIX}${key}:${what}`, label, style });
const byKey = (key: string): Found | undefined => findPlugins().find(({ id }) => keyOf(id) === key);

export function cardOf(one: Found, note = "", more: object[] = []) {
  const { id, entry, plugin } = one;
  const key = keyOf(id);
  const button = buttonFor(key);
  const pages = Math.ceil(Object.keys(plugin?.settings ?? {}).length / FIELDS);
  const settings = Array.from({ length: pages }, (_, page) => button(`settings-${page}`, pages > 1 ? `Settings ${page + 1}` : "Settings"));
  const rows = plugin
    ? [
        { type: ComponentType.ActionRow as const, components: [entry.on ? button("off", "Turn off") : button("on", "Turn on", ButtonStyle.Primary), ...settings, ...checkButtons(one, button)] },
        { type: ComponentType.ActionRow as const, components: [button("here", "This channel"), button("everywhere", "Everywhere"), button("nowhere", "Nowhere")] },
        {
          type: ComponentType.ActionRow as const,
          components: [{ type: ComponentType.ChannelSelect as const, custom_id: `${PREFIX}${key}:places`, placeholder: "Or choose channels and threads", channel_types: PLACE_TYPES, min_values: 1, max_values: MOST_PLACES }],
        },
      ]
    : // Its settings cannot be read, but it can be switched off.
      entry.on ? [{ type: ComponentType.ActionRow as const, components: [button("off", "Turn off")] }] : [];
  return { content: showText(one, note), components: [...rows, ...(more as typeof rows)], allowedMentions: { parse: [] as [] } };
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

async function refuse(interaction: ChatInputCommandInteraction | ButtonInteraction | AnySelectMenuInteraction | ModalSubmitInteraction): Promise<boolean> {
  if (mayDecide(interaction.user.id)) return false;
  await interaction.reply({ content: "Plugins are for the operator of this bot.", ephemeral: true });
  return true;
}

export async function handlePlugins(interaction: ChatInputCommandInteraction, note: () => string): Promise<void> {
  if (await refuse(interaction)) return;
  const say = (content: string) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
  const what = interaction.options.getSubcommand();
  try {
    if (what === "list") return void (await say(listText(findPlugins())));
    if (what === "add") {
      const one = add(interaction.options.getString("folder", true));
      return void (await interaction.reply({ ...cardOf(one), ephemeral: true }));
    }
    const name = interaction.options.getString("name", true);
    const named = findPlugins().filter((found) => nameOf(found).toLowerCase() === name.trim().toLowerCase());
    const one = byKey(name) ?? named[0];
    if (!byKey(name) && named.length > 1) return void (await say(`There are ${named.length} with this name. Pick one of the suggestions, which say where each is.`));
    if (!one) return void (await say(`There is no plugin ${plain(name)}. \`/plugins list\` has them all.`));
    if (what === "remove") return void (await say(remove(one) + note()));
    await interaction.reply({ ...cardOf(one), ephemeral: true });
  } catch (err) {
    await say(`❌ ${plain((err as Error).message)}`);
  }
}

/** Off at first: adding it says nothing about where it may work. Throws with what is wrong with it. */
export function add(folder: string): Found {
  if (!path.isAbsolute(folder)) throw new Error("Give the full path, from / on");
  const dir = path.resolve(folder);
  try {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${dir}`);
    readPlugin(dir);
  } catch (err) {
    if (!["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    throw new Error(`The bot may not read ${dir}. On a Mac started with start:mac, list the folder in MAC_SHARE_READONLY`);
  }
  const known = findPlugins().find((one) => labelOf(one.id) === "local" && one.dir === dir);
  const id = known?.id ?? `local:${dir}`;
  if (!known) change(id, { dir, on: false });
  log.info("Plugin added", { id });
  return findPlugins().find((one) => one.id === id)!;
}

export function remove(one: Found): string {
  const name = plain(nameOf(one));
  if (labelOf(one.id) === "official") throw new Error(`${nameOf(one)} comes with the bot and cannot be removed. Turn it off with /plugins show`);
  forget(one.id, true);
  noteRemoved(one.id);
  log.info("Plugin removed", { id: one.id });
  return `Removed **${name}**, with its keys and what it had saved.${existsSync(one.dir) ? ` Its folder is still there: \`${one.dir.replace(/`/g, "")}\`.` : ""} What it did while it was on is not undone.`;
}

/** `/plugins show|remove name:`. Two can have the same name, so the value is never the name. */
export function pluginChoices(typed: string): { name: string; value: string }[] {
  let all: Found[];
  try {
    all = findPlugins();
  } catch {
    return []; // the command says why
  }
  return all
    .filter((one) => nameOf(one).toLowerCase().includes(typed.trim().toLowerCase()))
    .slice(0, 25)
    .map((one) => {
      const label = `${nameOf(one).slice(0, 60)} (${labelOf(one.id)}, ${one.entry.on ? "on" : "off"})`;
      const isTwice = all.some((other) => other !== one && nameOf(other) === nameOf(one));
      return { name: isTwice ? `${label} …${one.dir.slice(-(100 - label.length - 2))}` : label, value: keyOf(one.id) };
    });
}

export const isPluginAutocomplete = ({ commandName }: AutocompleteInteraction): boolean => commandName === pluginsCommand.name;

// ---------------------------------------------------------------------------
// Buttons, the menu and the pop-up
// ---------------------------------------------------------------------------

type Click = ButtonInteraction | AnySelectMenuInteraction | ModalSubmitInteraction;

export function pluginClick(interaction: Interaction): Click | undefined {
  // Only buttons, menus and pop-ups have one.
  return "customId" in interaction && interaction.customId.startsWith(PREFIX) ? (interaction as Click) : undefined;
}

export async function handlePluginClick(click: Click, note: () => string): Promise<void> {
  if (await refuse(click)) return;
  const [key = "", what = ""] = click.customId.slice(PREFIX.length).split(":");
  let one: Found | undefined;
  try {
    one = byKey(key);
  } catch (err) {
    return void (await click.reply({ content: `❌ ${plain((err as Error).message)}`, ephemeral: true }));
  }
  const show = async (content: Found | undefined, more: string) => {
    const card = content ? cardOf(content, more) : { content: "This plugin is not there any more.", components: [] };
    if (click.isModalSubmit() && !click.isFromMessage()) await click.reply({ ...card, ephemeral: true });
    else await (click as ButtonInteraction).update(card);
  };
  if (!one) return void (await show(undefined, ""));
  if (isWakeButton(what) && click.isButton()) return void (await handleWake(click, one, key, what));
  const page = Number(/^settings-(\d)$/.exec(what)?.[1] ?? NaN);
  let said: string;
  try {
    if (what === "off") said = switchOff(one);
    else if (!one.plugin) throw new Error("It cannot be used as it is");
    else if (Number.isNaN(page)) said = act(one, one.plugin, what, click as Exclude<Click, ModalSubmitInteraction>);
    else if (onPage(one.plugin, page).length === 0) throw new Error(OLD_BUTTON);
    else if (click.isModalSubmit()) said = saveSettings(one, one.plugin, page, (field) => fieldOf(click, field));
    else return void (await click.showModal(settingsForm(one.plugin, key, page, one.entry.settings, readKeys(one.id))));
  } catch (err) {
    said = `\n\n❌ ${plain((err as Error).message)}`;
    return void (await show(byKey(key), said));
  }
  noteChanged(one.id);
  log.info("Plugin changed", { id: one.id, what });
  await show(byKey(key), `\n\n${said}${note()}`);
}

/** The check can take a minute, and Discord waits three seconds. */
async function handleWake(click: ButtonInteraction, one: Found, key: string, what: string): Promise<void> {
  await click.deferUpdate();
  if (atWork.has(key)) return; // a second click changes nothing
  atWork.add(key);
  const show = (note: string, more?: object) => {
    const now = byKey(key);
    return click.editReply(now ? cardOf(now, `\n\n${note}`, more ? [more] : []) : { content: "This plugin is not there any more.", components: [] });
  };
  try {
    if (!one.plugin?.check || !one.entry.on) throw new Error(OLD_BUTTON);
    if (what !== "wake-nobody") await click.editReply({ content: showText(one, "\n\n⏳ The check is running. This can take a minute."), components: [] });
    const { note, more } = await wakeClick(one, what, click, buttonFor(key));
    await show(note, more);
  } catch (err) {
    await show(`❌ ${plain((err as Error).message.slice(0, 600))}`);
  } finally {
    atWork.delete(key);
  }
}

/** Plugins whose check runs for somebody who pressed a button. */
const atWork = new Set<string>();

const OLD_BUTTON = "This button is from another version. Use the ones here";

function switchOff({ id }: Found): string {
  change(id, { on: false });
  return "It is off.";
}

/** The channel, for a thread in it too: its threads come and go. */
const here = ({ channel, channelId }: Click): string => (channel?.isThread() && channel.parentId ? channel.parentId : channelId!);

function act({ id, entry }: Found, plugin: Plugin, what: string, click: Exclude<Click, ModalSubmitInteraction>): string {
  if (what === "on") {
    const missing = missingSettings(plugin, entry.settings, readKeys(id));
    if (missing.length > 0) throw new Error(`It first needs a value for ${missing.join(", ")}. Press Settings`);
    if (entry.places.length === 0) refuseProfiles([here(click)]);
    const places = entry.places.length > 0 ? entry.places : [here(click)];
    change(id, { on: true, places });
    return covers({ ...entry, places }, { channelId: click.channelId!, parentId: here(click) }) ? "It is on." : "It is on, but not in this channel. **This channel** adds it.";
  }
  const places = what === "here" ? [...new Set([...entry.places.filter((place) => place !== EVERYWHERE), here(click)])] : what === "everywhere" ? [EVERYWHERE] : what === "nowhere" ? [] : click.isAnySelectMenu() ? [...click.values] : undefined;
  if (!places) throw new Error(OLD_BUTTON);
  const parents = "channels" in click ? click.channels : undefined;
  // One that got a profile since then does no harm: an agent there has no plugins.
  refuseProfiles(places.filter((place) => !entry.places.includes(place)), (place) => parentOf(parents?.get(place)));
  change(id, { places });
  return `Saved where it works.${entry.on ? "" : " It is still off."}`;
}

/** Of a thread the channel it is in. Discord gives a channel in full, or as plain data. */
function parentOf(channel: object | undefined | null): string | undefined {
  const { parentId, parent_id } = (channel ?? {}) as { parentId?: string | null; parent_id?: string | null };
  return parentId ?? parent_id ?? undefined;
}

/** An agent with a profile has what is listed there and nothing else. */
function refuseProfiles(places: string[], parentIn: (place: string) => string | undefined = () => undefined): void {
  const limited = places.find((place) => place !== EVERYWHERE && profileAt(place, parentIn(place)));
  if (limited) throw new Error("The agent there has a profile, and gets nothing that is not listed in it");
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const onPage = ({ settings }: Plugin, page: number): [string, Setting][] => Object.entries(settings).slice(page * FIELDS, (page + 1) * FIELDS);
const REMOVE = "-";

export function settingsForm(plugin: Plugin, key: string, page: number, given: Record<string, Value>, keys: Record<string, string>) {
  return {
    custom_id: `${PREFIX}${key}:settings-${page}`,
    title: `Settings of ${plugin.name}`.slice(0, 45),
    components: onPage(plugin, page).map(([name, setting]) => {
      const saved = setting.sensitive && Boolean(keys[name]);
      const hint = saved ? `Saved. Empty keeps it, ${REMOVE} removes it.` : setting.description;
      return { type: ComponentType.Label as const, label: setting.title, ...(hint ? { description: hint.slice(0, 100) } : {}), component: inputFor(name, setting, given[name]) };
    }),
  };
}

function inputFor(name: string, setting: Setting, given: Value | undefined) {
  const now = given ?? setting.default;
  const choices = setting.type === "boolean" ? ["yes", "no"] : setting.options;
  if (choices) {
    const chosen = typeof now === "boolean" ? (now ? "yes" : "no") : now;
    return { type: ComponentType.StringSelect as const, custom_id: name, required: false, min_values: 0, max_values: 1, options: choices.map((value) => ({ label: value, value, default: value === chosen })) };
  }
  // A key is never sent back to Discord.
  return { type: ComponentType.TextInput as const, custom_id: name, style: TextInputStyle.Short, required: false, max_length: 1000, ...(setting.sensitive || now === undefined ? {} : { value: String(now) }) };
}

function fieldOf(submitted: ModalSubmitInteraction, name: string): string {
  const field = submitted.fields.getField(name);
  return ("values" in field ? (field.values as readonly string[])[0] : (field as { value?: string }).value)?.trim() ?? "";
}

function checkedValue(setting: Setting, text: string): Value {
  try {
    return valueFrom(setting, text);
  } catch (err) {
    throw new Error(`${(err as Error).message}. Nothing was saved`);
  }
}

/** All of the page or nothing, so that a mistake in one does not leave half of it. */
export function saveSettings({ id, entry }: Found, plugin: Plugin, page: number, read: (name: string) => string): string {
  const fields = onPage(plugin, page);
  const typed = fields.map(([name, setting]) => ({ name, setting, text: read(name) }));
  const values = typed.filter(({ setting }) => !setting.sensitive).map(({ name, setting, text }) => [name, text === "" ? undefined : checkedValue(setting, text)] as const)
    // The pop-up shows the default. Sent back as it was, it is not a choice: a new version can have another one.
    .map(([name, value]) => [name, value === plugin.settings[name]!.default && !Object.hasOwn(entry.settings, name) ? undefined : value] as const);
  const secrets = typed.filter(({ setting, text }) => setting.sensitive && text !== "");
  const without = Object.fromEntries(Object.entries(entry.settings).filter(([name]) => !values.some(([changed]) => changed === name)));
  const settings = { ...without, ...Object.fromEntries(values.flatMap(([name, value]) => (value === undefined ? [] : [[name, value]]))) };
  if (secrets.length > 0) {
    const old = readKeys(id);
    writeKeys(id, Object.fromEntries([...Object.entries(old).filter(([name]) => !secrets.some((secret) => secret.name === name)), ...secrets.flatMap(({ name, text }) => (text === REMOVE ? [] : [[name, text]]))]));
  }
  change(id, { settings });
  const missing = missingSettings(plugin, settings, readKeys(id));
  return missing.length > 0 ? `Saved. It still needs ${plain(missing.join(", "))}.` : "Saved.";
}
