// ---------------------------------------------------------------------------
// The part of a plugin's card about GitHub: where it is from, and what is newer
//
// Turning it on is the operator's yes to one commit, and Update is their yes to another. So
// both say which commit it is, what will run, and what will not work any more.
// ---------------------------------------------------------------------------

import { ButtonStyle } from "discord.js";
import { lookForUpdate } from "../plugins/github.js";
import { commandLine, readPlugin, type Plugin } from "../plugins/manifest.js";
import { missingPrograms, type Found } from "../plugins/service.js";
import { isGiven, missingSettings } from "../plugins/settings.js";
import { dropNext, filesDir, offerKept, OLD_BUTTON, useNext, type Version, type Versions } from "../plugins/versions.js";
import type { MakeButton } from "./plugin-check.js";
import { code, few, plain } from "./plugin-text.js";

const MOST_LINK = 250;
/** Of the name of a repository, a folder and a branch. The link has the whole name. */
const MOST_NAME = 60;

const date = (committedAt: string): string => `<t:${Math.floor(Date.parse(committedAt) / 1000)}:D>`;
const short = (commit: string): string => code(commit.slice(0, 7));
const start = (name: string): string => (name.length > MOST_NAME ? `${name.slice(0, MOST_NAME)}…` : name);
const end = (name: string): string => (name.length > MOST_NAME ? `…${name.slice(-MOST_NAME)}` : name);

const commitText = ({ commit, committedAt }: Version): string => `commit ${short(commit)} of ${date(committedAt)}`;

/** Leads to the commit, not to a branch: that can say something else by the time somebody reads it. */
function filesLink({ repository, commit }: Version, folder: string): string {
  const root = `https://github.com/${repository}/tree/${commit}`;
  const path = folder.split("/").map(encodeURIComponent).join("/").replace(/\(/g, "%28").replace(/\)/g, "%29"); // one would end the link
  const whole = folder ? `${root}/${path}` : root;
  return `[Its files](<${whole.length <= MOST_LINK ? whole : root}>)`;
}

/** Whether there is anything to look for. Who names a tag or a commit wants that one. */
const isFollowing = (ref: string): boolean => ref === "HEAD" || ref.startsWith("refs/heads/");

function refText({ ref }: Version): string {
  if (isFollowing(ref)) return `Updates come from ${ref === "HEAD" ? "the default branch" : `the branch ${code(end(ref.slice("refs/heads/".length)))}`}, and only when you take them.`;
  const what = ref.startsWith("refs/tags/") ? `the tag ${code(end(ref.slice("refs/tags/".length)))}` : "this commit";
  return `It stays at ${what}. For another version give \`/plugins add\` its address.`;
}

const FROM_ANYBODY = "⚠️ **This commit can be from anybody.** It is not the newest one of a branch, and GitHub shows commits of other people's copies under this address too.";
export const NOT_REVIEWED = "⚠️ **Nobody has reviewed it.** Its programs run as the bot's user and can read every key of the bot, and agents do what its skills say.";

/** What each program is for, and its command line. */
const commandsOf = ({ services, check, server, tools }: Plugin): [string, string][] => [
  ...Object.entries(services).map(([name, { command }]): [string, string] => [`${code(name)} (stays on)`, commandLine(command)]),
  ...(check ? [["the check", commandLine(check.command)] as [string, string]] : []),
  ...(server ? [["the server", commandLine(server.command)] as [string, string]] : []),
  ...tools.map(({ name, command }): [string, string] => [code(name), commandLine(command)]),
];

/** All command lines in full. What a skill tells agents to run is only in the skill. */
export const runsText = (title: string, plugin: Plugin): string =>
  `**${title}:** ${commandsOf(plugin).map(([what, line]) => `${what} ${code(line)}`).join(" · ") || "no program by itself"}`;

export function originLines({ versions, entry }: Found): string[] {
  if (!versions) return [NOT_REVIEWED];
  const { used, folder } = versions;
  return [
    `From **${plain(start(used.repository))}**${folder ? `, folder ${code(end(folder))}` : ""}, ${commitText(used)}.`,
    `${filesLink(used, folder)}. ${refText(used)}`,
    ...(used.isOnlyNumber ? [FROM_ANYBODY] : []),
    `${NOT_REVIEWED}${entry.on ? "" : " Read its files before you turn it on."}`,
  ];
}

export const keptLines = ({ versions }: Found): string[] => (versions?.kept ? [`**Kept:** ${plain(versions.kept.version)}, ${commitText(versions.kept)}`] : []);

// ---------------------------------------------------------------------------
// A version that waits
// ---------------------------------------------------------------------------

/** What costs the operator something first: only the first few are named. */
const partsOf = ({ tools, skills, check, settings, server, services }: Plugin): string[] => [
  ...Object.values(settings).map(({ title }) => `setting ${plain(title)}`),
  ...Object.keys(services).map((name) => `${code(name)}, which stays on`),
  ...(check ? ["a check"] : []),
  ...(server ? ["a server with tools"] : []),
  ...skills.map(({ name }) => `skill ${code(name)}`),
  ...tools.map(({ name }) => `tool ${code(name)}`),
];

function comparison(before: Plugin | undefined, after: Plugin): string[] {
  if (!before) return [];
  const [old, now] = [partsOf(before), partsOf(after)];
  const lines = {
    New: now.filter((part) => !old.includes(part)),
    Gone: old.filter((part) => !now.includes(part)),
    "Runs something else": commandsOf(after).filter(([what, line]) => commandsOf(before).some(([other, was]) => other === what && was !== line)).map(([what]) => what),
  };
  return Object.entries(lines).flatMap(([title, parts]) => (parts.length > 0 ? [`**${title}:** ${few(parts)}`] : []));
}

/** Values that count now, and do not for the new version: its setting is of another kind, has another name, or is gone. */
function lostValues(before: Plugin | undefined, after: Plugin, given: Found["entry"]["settings"], keys: Record<string, string>): string[] {
  return Object.entries(before?.settings ?? {}).flatMap(([name, old]) => {
    const now = after.settings[name];
    return isGiven(name, old, given, keys) && !(now && isGiven(name, now, given, keys)) ? [plain(old.title)] : [];
  });
}

/** What will not work as before. */
function consequences({ plugin: before, entry }: Found, after: Plugin, keys: Record<string, string>): string[] {
  const programs = missingPrograms(after), settings = missingSettings(after, entry.settings, keys);
  const lost = lostValues(before, after, entry.settings, keys);
  return [
    ...(programs.length > 0 ? [`⚠️ **After this it does nothing:** this machine does not have ${few(programs)}.`] : []),
    ...(settings.length > 0 ? [`⚠️ **After this it does nothing until it has a value for** ${few(settings.map(plain), 3)}.`] : []),
    ...(lost.length > 0 ? [`⚠️ It does not take over what you gave for ${few(lost)}.`] : []),
    ...(after.check && entry.on && entry.wakesIn ? [`⚠️ **Its check wakes agents** in <#${entry.wakesIn}>, and runs every ${after.check.every}.`] : []),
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

/** It is the one that was kept, which can be older or newer. */
const isKept = ({ next, kept }: Versions): boolean => next !== undefined && next.files === kept?.files;
/** By its number, or by its commit when both have the same. */
const labelOf = (one: Version, used: Version): string => (one.version === used.version ? one.commit.slice(0, 7) : one.version);

function question(versions: Versions): string {
  const { used, next } = versions;
  if (isKept(versions)) return `**Use ${plain(labelOf(next!, used))}?**`;
  return next!.version === used.version ? "**Update?** The author did not change the version number." : `**Update to ${plain(next!.version)}?**`;
}

/** What the operator says yes or no to. */
export function updateLines(one: Found & { versions: Versions }, keys: Record<string, string>): string[] {
  const { id, plugin: before, versions } = one;
  const { used } = versions, next = versions.next!;
  const { plugin: after, problem } = nextPlugin(id, versions);
  const isMoved = next.repository.toLowerCase() !== used.repository.toLowerCase();
  const isOlder = !isKept(versions) && Date.parse(next.committedAt) < Date.parse(used.committedAt);
  return [
    question(versions),
    `It is ${commitText(next)}. You have ${short(used.commit)} of ${date(used.committedAt)}.`,
    `[What is different](<https://github.com/${next.repository}/compare/${used.commit}..${next.commit}>) in its files. Read it first: only names and command lines are compared here.`,
    ...(isOlder ? ["⚠️ **It is older** than the one you have."] : []),
    ...(isMoved ? [`⚠️ **The repository is ${plain(start(next.repository))} now.** Before it was ${plain(start(used.repository))}.`] : []),
    ...(next.name !== used.name ? [`⚠️ **It is called ${plain(next.name)} then.** Agents get its tools and skills under that name.`] : []),
    ...(next.isOnlyNumber ? [FROM_ANYBODY] : []),
    ...(problem ? [`❌ It cannot be used: ${plain(problem.slice(0, 200))}`] : []),
    ...(after ? [NOT_REVIEWED, runsText("Will run", after), ...consequences(one, after, keys), ...comparison(before, after)] : []),
    ...(next.ref !== used.ref ? [`After this: ${refText(next)}`] : []),
    "Settings, keys and places stay. The version you have is kept, and you can return to it. **Not now** brings back the other buttons.",
  ];
}

// ---------------------------------------------------------------------------
// The buttons
// ---------------------------------------------------------------------------

export function versionButtons<T>({ id, versions }: Found, button: MakeButton<T>): T[] {
  if (!versions) return [];
  const { used, kept, next } = versions;
  if (next) return [button(`skip-${next.files}`, "Not now"), ...(nextPlugin(id, versions).plugin ? [button(`update-${next.files}`, isKept(versions) ? "Use it" : "Update", ButtonStyle.Primary)] : [])];
  return [
    ...(isFollowing(used.ref) ? [button("look", "Look for an update")] : []),
    ...(kept ? [button(`kept-${kept.files}`, `Use ${labelOf(kept, used)}`)] : []),
  ];
}

export const isVersionButton = (what: string): boolean => /^(?:look$|skip-|update-|kept-)/.test(what);

/** What the card says next. Empty when it asks something. Throws with a reason for the operator. */
export async function versionClick({ id, versions }: Found, what: string): Promise<string> {
  if (what === "look") {
    if (versions && !isFollowing(versions.used.ref)) throw new Error(OLD_BUTTON);
    return (await lookForUpdate(id)).what === "next" ? "" : "Nothing is newer.";
  }
  const act = what.slice(0, what.indexOf("-")), files = what.slice(what.indexOf("-") + 1);
  if (act === "kept") {
    offerKept(id, files);
    return "";
  }
  if (act === "skip") {
    dropNext(id, files);
    return "Nothing was changed.";
  }
  if (versions?.next) readPlugin(filesDir(id, versions.next)); // or it would take the place of one that works
  const { used } = useNext(id, files);
  return `It is ${plain(used.version)} now, commit ${short(used.commit)}.`;
}
