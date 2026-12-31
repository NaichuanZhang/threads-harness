// ---------------------------------------------------------------------------
// The part of a plugin's card about GitHub: where it is from, and what is newer
//
// Turning it on is the operator's yes to one commit, and Update is their yes to another. So
// both say which commit it is, what will run, and what will not work any more.
// ---------------------------------------------------------------------------

import { ButtonStyle } from "discord.js";
import { lookForUpdate } from "../plugins/github.js";
import { commandLine, readPlugin, type Plugin } from "../plugins/manifest.js";
import { forgetRuns, missingPrograms, type Found } from "../plugins/service.js";
import { isGiven, missingSettings, valueOf } from "../plugins/settings.js";
import { dropNext, filesDir, useKept, useNext, type Version, type Versions } from "../plugins/versions.js";
import { code, few, plain } from "./plugin-text.js";

const MOST_LINK = 250;
const MOST_FOLDER = 60;

const date = (committedAt: string): string => `<t:${Math.floor(Date.parse(committedAt) / 1000)}:D>`;

/** Leads to the commit, not to a branch: that can say something else by the time somebody reads it. */
function commitText({ repository, commit, committedAt }: Version, folder: string): string {
  const root = `https://github.com/${repository}/tree/${commit}`;
  const whole = folder ? `${root}/${folder.split("/").map(encodeURIComponent).join("/")}` : root;
  return `[${code(commit.slice(0, 7))}](<${whole.length <= MOST_LINK ? whole : root}>) of ${date(committedAt)}`;
}

/** Whether the same address can lead to something else later. */
const isFollowing = ({ ref }: Version): boolean => ref === "HEAD" || ref.startsWith("refs/heads/");

function refText({ ref }: Version): string {
  if (ref === "HEAD") return "It follows the default branch.";
  if (ref.startsWith("refs/heads/")) return `It follows the branch ${code(ref.slice("refs/heads/".length))}.`;
  const what = ref.startsWith("refs/tags/") ? `the tag ${code(ref.slice("refs/tags/".length))}` : "this commit";
  return `It stays at ${what}. For another version give \`/plugins add\` its address.`;
}

const FROM_ANYBODY = "⚠️ **This commit can be from anybody.** It is not the newest one of a branch, and GitHub shows commits of other people's copies under the same address. Its page says when it belongs to no branch.";
export const NOT_REVIEWED = "⚠️ **Nobody has reviewed it.** Its programs run as the bot's user and can read every key of the bot, and agents do what its skills say.";

/** Every program it can start, each in full. Empty when there is none. */
export function runsText(title: string, { tools, check }: Plugin): string {
  const all = [...tools.map(({ name, command }) => `${code(name)} ${code(commandLine(command))}`), ...(check ? [`the check ${code(commandLine(check.command))}`] : [])];
  return all.length > 0 ? `**${title}:** ${all.join(" · ")}` : "";
}

export function originLines({ versions, entry }: Found): string[] {
  if (!versions) return [NOT_REVIEWED];
  const { used, folder } = versions;
  return [
    `From **${plain(used.repository)}**${folder ? `, folder ${code(folder.length > MOST_FOLDER ? `…${folder.slice(-MOST_FOLDER)}` : folder)}` : ""}, commit ${commitText(used, folder)}. ${refText(used)}`,
    ...(used.isOnlyNumber ? [FROM_ANYBODY] : []),
    `${NOT_REVIEWED}${entry.on ? "" : " Read its files before you turn it on."}`,
  ];
}

export const keptLines = ({ versions }: Found): string[] => (versions?.kept ? [`**Kept:** ${plain(versions.kept.version)}, commit ${commitText(versions.kept, versions.folder)}`] : []);

// ---------------------------------------------------------------------------
// A version that waits
// ---------------------------------------------------------------------------

const partsOf = ({ tools, skills, check, settings }: Plugin): string[] => [
  ...tools.map(({ name }) => `tool ${code(name)}`),
  ...skills.map(({ name }) => `skill ${code(name)}`),
  ...(check ? ["a check"] : []),
  ...Object.values(settings).map(({ title }) => `setting ${plain(title)}`),
];

function comparison(before: Plugin | undefined, after: Plugin): string[] {
  if (!before) return [];
  const [old, now] = [partsOf(before), partsOf(after)];
  const added = now.filter((part) => !old.includes(part)), gone = old.filter((part) => !now.includes(part));
  return [...(added.length > 0 ? [`**New:** ${few(added)}`] : []), ...(gone.length > 0 ? [`**Gone:** ${few(gone)}`] : [])];
}

/** What it lacks here, and saved values that do not count for it. */
function consequences(after: Plugin, given: Found["entry"]["settings"], keys: Record<string, string>): string[] {
  const programs = missingPrograms(after), settings = missingSettings(after, given, keys);
  const lost = Object.entries(after.settings).filter(([name, setting]) => Object.hasOwn(setting.sensitive ? keys : given, name) && !isGiven(name, setting, given, keys));
  return [
    ...(programs.length > 0 ? [`⚠️ **After this it does nothing:** this machine does not have ${programs.join(", ")}.`] : []),
    ...(settings.length > 0 ? [`⚠️ **After this it does nothing until it has a value for** ${few(settings.map(plain))}.`] : []),
    ...(lost.length > 0 ? [`⚠️ What you gave for ${few(lost.map(([name, setting]) => {
      const usual = valueOf(name, setting, given, keys);
      return `${plain(setting.title)}${usual === undefined ? "" : ` (then ${plain(String(usual).slice(0, 40))})`}`;
    }))} does not fit any more.`] : []),
  ];
}

export const waits = ({ versions }: Found): boolean => versions?.next !== undefined;

function nextPlugin(id: string, { next }: Versions): { plugin?: Plugin; problem?: string } {
  try {
    return { plugin: readPlugin(filesDir(id, next!)) };
  } catch (err) {
    return { problem: (err as Error).message };
  }
}

/** What the operator says yes or no to. `runs`: the line that has to be there, whatever else there is no room for. */
export function updateLines({ id, plugin: before, versions, entry }: Found & { versions: Versions }, keys: Record<string, string>): { lines: string[]; runs?: string } {
  const { used, folder } = versions, next = versions.next!;
  const { plugin: after, problem } = nextPlugin(id, versions);
  const isMoved = next.repository.toLowerCase() !== used.repository.toLowerCase();
  const runs = after && runsText("Will run", after);
  const lines = [
    next.version === used.version ? `**Update?** The author did not change the version number.` : `**Update to ${plain(next.version)}?**`,
    `It is commit ${commitText(next, folder)}. You have ${commitText(used, folder)}. [What is different](<https://github.com/${next.repository}/compare/${used.commit}..${next.commit}>)`,
    ...(Date.parse(next.committedAt) < Date.parse(used.committedAt) ? ["⚠️ **It is older** than the one you have."] : []),
    ...(isMoved ? [`⚠️ **The repository is ${plain(next.repository)} now.** Before it was ${plain(used.repository)}.`] : []),
    ...(next.isOnlyNumber ? [FROM_ANYBODY] : []),
    ...(problem ? [`❌ It cannot be used: ${plain(problem.slice(0, 200))}`] : []),
    ...(after ? [NOT_REVIEWED, ...(runs ? [runs] : []), ...consequences(after, entry.settings, keys), ...comparison(before, after)] : []),
    "Settings, keys and places stay. The one you have is kept too, so that you can go back.",
  ];
  return { lines, ...(runs ? { runs } : {}) };
}

// ---------------------------------------------------------------------------
// The buttons
// ---------------------------------------------------------------------------

type MakeButton<T> = (what: string, label: string, style?: ButtonStyle.Primary | ButtonStyle.Secondary) => T;

export function versionButtons<T>({ id, versions }: Found, button: MakeButton<T>): T[] {
  if (!versions) return [];
  const { used, kept, next } = versions;
  if (next) return [button(`skip-${next.files}`, "Not now"), ...(nextPlugin(id, versions).plugin ? [button(`update-${next.files}`, "Update", ButtonStyle.Primary)] : [])];
  return [
    ...(isFollowing(used) ? [button("look", "Look for an update")] : []),
    ...(kept ? [button(`kept-${kept.files}`, `Use ${kept.version === used.version ? kept.commit.slice(0, 7) : kept.version}`)] : []),
  ];
}

export const isVersionButton = (what: string): boolean => /^(?:look$|skip-|update-|kept-)/.test(what);

/** What the card says next. Throws with a reason for the operator. */
export async function versionClick({ id, versions }: Found, what: string): Promise<string> {
  if (what === "look") {
    const { what: found } = await lookForUpdate(id);
    return found === "next" ? "" : "Nothing is newer. Its files are as they are in that commit.";
  }
  const [act = "", ...rest] = what.split("-");
  const files = rest.join("-");
  if (act === "skip") {
    dropNext(id, files);
    return "Not updated.";
  }
  if (act === "update" && versions?.next) readPlugin(filesDir(id, versions.next)); // or it would take the place of one that works
  const { used } = act === "update" ? useNext(id, files) : useKept(id, files);
  forgetRuns(id);
  return `It is ${plain(used.version)} now, commit ${code(used.commit.slice(0, 7))}.`;
}
