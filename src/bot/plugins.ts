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
import { addFromGitHub, type Brought } from "../plugins/github.js";
import { covers, findPlugins, forgetRuns, missingPrograms, nameOf, originOf, runsOf, type Found } from "../plugins/service.js";
import { isGiven, missingSettings, valueFrom, valueOf } from "../plugins/settings.js";
import { change, EVERYWHERE, forget, isLocal, isOfficial, keyOf, readKeys, writeKeys, type PluginId, type Value } from "../plugins/store.js";
import { OLD_BUTTON } from "../plugins/versions.js";
import { profileAt } from "../shared/config.js";
import { checkButtons, checkLines, isWakeButton, noteChanged, noteRemoved, noteUpdated, serviceLines, servicesSettled, wakeClick } from "./plugin-check.js";
import { isVersionButton, keptLines, NOT_REVIEWED, originLines, runsText, updateLines, versionButtons, versionClick, waits } from "./plugin-github.js";
import { code, few, plain } from "./plugin-text.js";
import { mayDecide } from "./skill-offers.js";

const log = createLogger("plugins");

const PREFIX = "plugin:";
/** Discord takes five fields in a pop-up. */
const FIELDS = 5;
const MOST_PLACES = 25;
/** Of a suggestion. */
const MOST_CHOICE = 100;
/** Of a tool's name, which a server can choose freely. */
const MOST_TOOL = 64;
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
      description: "Get a plugin from GitHub, or use one from a folder on the bot's machine",
      type: ApplicationCommandOptionType.Subcommand,
      options: [{ name: "from", description: "https://github.com/owner/name, also with /tree/branch/folder, or the full path of a folder", type: ApplicationCommandOptionType.String, required: true }],
    },
    { name: "remove", description: "Take away a plugin you added, with its keys", type: ApplicationCommandOptionType.Subcommand, options: [nameOption] },
  ],
} as const;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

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
  if (found.length === 0) return "There are no plugins. `/plugins add` takes one from GitHub, or from a folder on the bot's machine.";
  const lines = found.map((one) => `**${plain(nameOf(one))}** (${plain(originOf(one))}) ${stateOf(one)}${one.entry.on && !one.problem ? `, ${placesOf(one.entry.places)}` : ""}${waits(one) ? " · a version waits for your answer" : ""}\n-# ${plain(one.plugin?.description ?? one.problem ?? "")}`);
  return fitting(["**Plugins.** `/plugins show` has the buttons.", ...lines]);
}

/** The name, warnings, which commit of whom, and what it runs. No author can write such a line: theirs begin with something else. */
const NEEDED = /^(?:⚠️|❌|From \*\*|It is commit |\*\*(?:Runs:|Will run:|Update|Use ))/;
const isNeeded = (line: string, index: number): boolean => index === 0 || NEEDED.test(line);

/** As many lines as a message takes, those that are needed before all others, and how many are missing. */
function fitting(lines: string[], most = MOST_CHARS - 80): string {
  const lengthOf = (some: readonly string[]) => some.join("\n").length + 1;
  const kept = lines.reduce<string[]>((all, line, index) => {
    const later = isNeeded(line, index) ? [] : lines.filter((other, at) => at > index && isNeeded(other, at));
    return lengthOf([...all, line, ...later]) <= most ? [...all, line] : all;
  }, []);
  const missing = lines.filter((line) => !kept.includes(line));
  if (missing.length === 0) return lines.join("\n");
  const warnings = missing.filter((line) => isNeeded(line, -1)).length;
  return [...kept, warnings > 0 ? `⚠️ **${warnings} more warning${warnings > 1 ? "s" : ""} did not fit here.**` : `-# … and ${missing.length} more`].join("\n");
}

/** The value that programs get. */
function settingLine(name: string, setting: Setting, given: Record<string, Value>, keys: Record<string, string>): string {
  const value = valueOf(name, setting, given, keys);
  const text = value === undefined ? (setting.required ? "**missing**" : "not set") : setting.sensitive ? "saved" : plain(String(value).slice(0, 80));
  return `${plain(setting.title)}: ${text}${value === undefined || isGiven(name, setting, given, keys) ? "" : " (usual)"}`;
}

function failure({ dir }: Found): string[] {
  const { last, failed } = runsOf(dir);
  const at = (time: number) => `<t:${Math.floor(time / 1000)}:R>`;
  return [
    ...(last ? [`Last run: ${code(last.tool.slice(0, MOST_TOOL))} ${at(last.at)}, ${last.ok ? "fine" : "it failed"}`] : []),
    ...(failed ? [`${failed === last ? "It said" : `Last failure, ${code(failed.tool.slice(0, MOST_TOOL))} ${at(failed.at)}`}: ${plain(failed.text.slice(-300))}`] : []),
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

const toolsText = ({ tools }: Plugin): string => (tools.length > 0 ? `**Tools:** ${tools.map(({ name }) => `\`${name}\``).join(", ")}` : "");

function sourceLines(one: Found): string[] {
  if (isOfficial(one.id)) return ["Comes with Threads Harness."];
  return isLocal(one.id) ? [`From \`${one.dir.replace(/`/g, "")}\` on the bot's machine.`, NOT_REVIEWED] : originLines(one);
}

/** `whole`: what just happened. It is there whatever else there is no room for. */
export function showText(one: Found, whole = ""): string {
  const note = whole.slice(0, MOST_NOTE);
  const { id, entry, plugin, versions } = one;
  const room = MOST_CHARS - 80 - note.length;
  const title = `**${plain(nameOf(one))}** ${plain(plugin?.version ?? "")} · ${stateOf(one)}`;
  if (versions?.next) return fitting([title, ...updateLines({ ...one, versions }, savedKeys(id))], room) + note;
  if (!plugin) return fitting([title, `From ${plain(originOf(one))}.`], room) + note;
  const settings = Object.entries(plugin.settings).map(([name, setting]) => settingLine(name, setting, entry.settings, savedKeys(id)));
  const runs = isOfficial(id) ? toolsText(plugin) : runsText("Runs", plugin);
  const missing = entry.on ? [] : missingPrograms(plugin); // when it is on, that is its problem
  return fitting([
    title,
    ...sourceLines(one),
    ...(runs ? [runs] : []),
    ...(missing.length > 0 ? [`⚠️ It cannot work here: this machine does not have ${few(missing)}.`] : []),
    `${isOfficial(id) ? "" : "The author says: "}${plain(plugin.description)}`,
    ...(plugin.skills.length > 0 ? [`**Skills:** ${plugin.skills.map(({ name }) => `\`${name}\``).join(", ")}`] : []),
    `**Where:** ${placesOf(entry.places)}${entry.on || entry.places.length > 0 ? "" : ". **Turn on** takes this channel and its threads"}`,
    ...(settings.length > 0 ? [`**Settings:** ${settings.join(" · ")}`] : []),
    ...serviceLines(one),
    ...checkLines(one),
    ...failure(one),
    ...keptLines(one),
  ], room) + note;
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

const buttonFor = (key: string) => (what: string, label: string, style: ButtonStyle.Primary | ButtonStyle.Secondary = ButtonStyle.Secondary) =>
  ({ type: ComponentType.Button as const, custom_id: `${PREFIX}${key}:${what}`, label, style });
const byKey = (key: string): Found | undefined => findPlugins().find(({ id }) => keyOf(id) === key);

/** The yes to one version, so an old card cannot turn on another. */
const turnOn = ({ versions }: Found): string => (versions ? `on-${versions.used.files}` : "on");

const row = <T>(components: T[]) => ({ type: ComponentType.ActionRow as const, components });

export function cardOf(one: Found, note = "", more: object[] = []) {
  const { id, entry, plugin } = one;
  const key = keyOf(id);
  const button = buttonFor(key);
  const versions = versionButtons(one, button);
  const pages = Math.ceil(Object.keys(plugin?.settings ?? {}).length / FIELDS);
  const settings = Array.from({ length: pages }, (_, page) => button(`settings-${page}`, pages > 1 ? `Settings ${page + 1}` : "Settings"));
  const usual = plugin
    ? [
        row([entry.on ? button("off", "Turn off") : button(turnOn(one), "Turn on", ButtonStyle.Primary), ...settings, ...checkButtons(one, button)]),
        row([button("here", "This channel"), button("everywhere", "Everywhere"), button("nowhere", "Nowhere")]),
        row([{ type: ComponentType.ChannelSelect as const, custom_id: `${PREFIX}${key}:places`, placeholder: "Or choose channels and threads", channel_types: PLACE_TYPES, min_values: 1, max_values: MOST_PLACES }]),
      ]
    : // Its settings cannot be read, but it can be switched off.
      entry.on ? [row([button("off", "Turn off")])] : [];
  // Update or not is one question, and nothing else is asked with it.
  const rows = [...(waits(one) ? [] : usual), ...(versions.length > 0 ? [row(versions)] : []), ...more];
  return { content: showText(one, note), components: rows as typeof usual, allowedMentions: { parse: [] as [] } };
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
  if (what === "add") return handleAdd(interaction);
  try {
    if (what === "list") return void (await say(listText(findPlugins())));
    const name = interaction.options.getString("name", true);
    const named = findPlugins().filter((found) => nameOf(found).toLowerCase() === name.trim().toLowerCase());
    const one = byKey(name) ?? named[0];
    if (!byKey(name) && named.length > 1) return void (await say(`There are ${named.length} with this name. Pick one of the suggestions, which say where each is.`));
    if (!one) return void (await say(`There is no plugin ${plain(name)}. \`/plugins list\` has them all.`));
    if (what === "remove") {
      await interaction.deferReply({ ephemeral: true }); // its programs get some seconds to end
      return void (await interaction.editReply({ content: (await remove(one)) + note(), allowedMentions: { parse: [] } }));
    }
    await interaction.reply({ ...cardOf(one), ephemeral: true });
  } catch (err) {
    await (interaction.deferred ? interaction.editReply({ content: failed(err) }) : say(failed(err)));
  }
}

/** Cut before the signs of a stranger's text get longer, so that Discord takes it. */
const failed = (err: unknown): string => `❌ ${plain((err as Error).message.slice(0, 900))}`;

/** GitHub can take a minute, and Discord waits three seconds. */
async function handleAdd(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  try {
    const from = interaction.options.getString("from", true).trim();
    if (!/^https?:/i.test(from)) {
      const { movedFrom, ...one } = add(from);
      return void (await interaction.editReply(cardOf(one, movedFrom && movedNote(movedFrom))));
    }
    const { id, what } = await addFromGitHub(from);
    log.info("Plugin added", { id, what });
    await interaction.editReply(cardOf(findPlugins().find((one) => one.id === id)!, ADDED[what]));
  } catch (err) {
    await interaction.editReply({ content: failed(err), allowedMentions: { parse: [] } });
  }
}

const movedNote = (from: string): string =>
  `\n\nIt takes the place of the one in \`${from.length > 100 ? "…" : ""}${from.slice(-100).replace(/`/g, "")}\`, which is gone: its settings, keys and places are here. It is off until you turn it on.`;

const ADDED: Record<Brought["what"], string> = {
  new: "\n\nIt is on the bot's machine now, and off. `/plugins remove` takes it away again.",
  same: "\n\nIt was here already, and nothing is newer at this address.",
  next: "",
};

/** Off at first: adding it says nothing about where it may work. Throws with what is wrong with it. */
export function add(folder: string): Found & { movedFrom?: string } {
  if (!path.isAbsolute(folder)) throw new Error("Give an address such as https://github.com/owner/name, or the full path of a folder, from / on");
  const dir = path.resolve(folder);
  let name: string;
  try {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${dir}`);
    ({ name } = readPlugin(dir));
  } catch (err) {
    if (!["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    throw new Error(`The bot may not read ${dir}. On a Mac started with start:mac, list the folder in MAC_SHARE_READONLY`);
  }
  const all = findPlugins().filter(({ id }) => isLocal(id));
  const known = all.find((one) => one.dir === dir);
  const moved = known ? undefined : movedTo(name, all);
  const id = known?.id ?? moved?.id ?? newLocalId(dir, all);
  change(id, known ? { name } : { dir, name, on: false });
  log.info("Plugin added", { id, movedFrom: moved?.dir });
  return { ...findPlugins().find((one) => one.id === id)!, ...(moved ? { movedFrom: moved.dir } : {}) };
}

/**
 * The plugin that is in this folder now, when the one it was in is gone: the bot is on another
 * machine, or somebody moved it. Its settings, keys and data go by its id, which stays. It
 * goes by the name in plugin.json: another plugin must not get the keys of this one.
 */
function movedTo(name: string, all: Found[]): Found | undefined {
  const gone = all.filter(({ dir, entry }) => entry.name === name && !existsSync(dir));
  return gone.length === 1 ? gone[0] : undefined;
}

/** The folder it is added from, unless that is the id of one that has moved away since. */
function newLocalId(dir: string, all: Found[]): PluginId {
  const taken = new Set(all.map(({ id }) => id));
  let id = `local:${dir}`;
  for (let n = 2; taken.has(id); n++) id = `local:${dir}#${n}`;
  return id;
}

export async function remove(one: Found): Promise<string> {
  const name = plain(nameOf(one));
  if (isOfficial(one.id)) throw new Error(`${nameOf(one)} comes with the bot and cannot be removed. Turn it off with /plugins show`);
  // Its programs save what they know when they end, so first they end.
  change(one.id, { on: false });
  await servicesSettled();
  const left = forget(one.id);
  noteRemoved(one.id);
  forgetRuns(one.dir);
  log.info("Plugin removed", { id: one.id, left });
  return `${left ? `⚠️ Some files could not be deleted, look in \`${left.replace(/`/g, "")}\`. ` : ""}Removed **${name}**, with its keys and what it had saved.${isLocal(one.id) && existsSync(one.dir) ? ` Its folder is still there: \`${one.dir.replace(/`/g, "")}\`.` : ""} What it did while it was on is not undone.`;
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
      const name = nameOf(one).slice(0, 40), source = originOf(one), room = MOST_CHOICE - name.length - " (…, off)".length;
      const label = `${name} (${source.length > room ? `…${source.slice(-room)}` : source}, ${one.entry.on ? "on" : "off"})`;
      const isTwice = isLocal(one.id) && all.some((other) => other !== one && nameOf(other) === nameOf(one));
      return { name: isTwice ? `${label} …${one.dir.slice(-(MOST_CHOICE - label.length - 2))}` : label, value: keyOf(one.id) };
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
    return void (await click.reply({ content: failed(err), ephemeral: true }));
  }
  const show = async (content: Found | undefined, more: string) => {
    const card = content ? cardOf(content, more) : { content: "This plugin is not there any more.", components: [] };
    if (click.isModalSubmit() && !click.isFromMessage()) await click.reply({ ...card, ephemeral: true });
    else await (click as ButtonInteraction).update(card);
  };
  if (!one) return void (await show(undefined, ""));
  if (isWakeButton(what) && click.isButton()) return void (await handleWake(click, one, key, what));
  if (isVersionButton(what) && click.isButton()) return void (await handleVersion(click, one, key, what, note));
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
    said = `\n\n${failed(err)}`;
    return void (await show(byKey(key), said));
  }
  noteChanged(one.id);
  log.info("Plugin changed", { id: one.id, what });
  await show(byKey(key), `\n\n${said}${note()}`);
}

/** Something that takes longer than the three seconds Discord waits. A second click meanwhile changes nothing. */
async function handleSlow(click: ButtonInteraction, one: Found, key: string, meanwhile: string, work: () => Promise<{ note: string; more?: object }>): Promise<void> {
  if ([ANY_BUTTON, click.customId].includes(ignored.get(key) ?? "")) return void (await click.deferUpdate());
  ignored.set(key, ANY_BUTTON);
  const show = (note: string, more?: object) => {
    const now = byKey(key);
    // The new card can be there before Discord has answered, and its buttons have to work.
    ignored.set(key, click.customId);
    return click.editReply(now ? cardOf(now, note && `\n\n${note}`, more ? [more] : []) : { content: "This plugin is not there any more.", components: [] });
  };
  try {
    await click.deferUpdate();
    if (meanwhile) await click.editReply({ content: showText(one, `\n\n⏳ ${meanwhile}`), components: [] });
    const { note, more } = await work();
    await show(note, more);
  } catch (err) {
    await show(`❌ ${plain((err as Error).message.slice(0, 450))}`); // what a note takes, once it is escaped
  } finally {
    if (ignored.get(key) === click.customId) ignored.delete(key); // or it is busy with another one by now
  }
}

const handleWake = (click: ButtonInteraction, one: Found, key: string, what: string): Promise<void> =>
  handleSlow(click, one, key, what !== "wake-nobody" && one.entry.on ? "The check is running. This can take a minute." : "", () => {
    if (!one.plugin?.check || !one.entry.on) throw new Error(OLD_BUTTON);
    return wakeClick(one, what, click, buttonFor(key));
  });

const handleVersion = (click: ButtonInteraction, one: Found, key: string, what: string, note: () => string): Promise<void> =>
  handleSlow(click, one, key, what === "look" ? "Asking GitHub. This can take a minute." : "", async () => {
    const said = await versionClick(one, what);
    if (!what.startsWith("update-")) return { note: said }; // the version in use is the same
    noteUpdated(one.id);
    log.info("Plugin updated", { id: one.id, what });
    return { note: said + note() };
  });

/** For each plugin that is busy with a button: which clicks change nothing. */
const ignored = new Map<string, string>();
const ANY_BUTTON = "any";

function switchOff({ id }: Found): string {
  change(id, { on: false });
  return "It is off.";
}

/** The channel, for a thread in it too: its threads come and go. */
const here = ({ channel, channelId }: Click): string => (channel?.isThread() && channel.parentId ? channel.parentId : channelId!);

function act(one: Found, plugin: Plugin, what: string, click: Exclude<Click, ModalSubmitInteraction>): string {
  const { id, entry } = one;
  if (what === turnOn(one)) {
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
