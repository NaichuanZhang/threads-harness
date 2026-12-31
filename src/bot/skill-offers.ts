// ---------------------------------------------------------------------------
// A skill from GitHub waits for the operator
//
// A skill tells agents with a shell what to do, so one from a stranger is as good as a
// program of theirs. Whoever asks for one, a person or an agent over the control socket,
// the operator sees what it is and decides. That stops mistakes and an agent that was
// talked into it. It is no wall: an agent with a shell can write the folder itself.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { ButtonStyle, ComponentType, type ButtonInteraction, type Client, type MessageCreateOptions } from "discord.js";
import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";
import { bytesOf } from "../skills/folder.js";
import { parseGitHubAddress } from "../skills/github-address.js";
import type { SkillService } from "../skills/service.js";
import type { SkillInstallGitHub, SkillOffer, SkillSource } from "../skills/types.js";

const log = createLogger("skills");

const PREFIX = "skill-offer:";
const KEPT_MS = 24 * 60 * 60_000;
/** Each has a folder of up to 20 MB, and is a message to the operator. */
const MOST_OPEN = 10;
const MOST_ANSWERED = 50;
/** What Discord takes, with some room. */
const MOST_CHARS = 1950;
const MOST_LINK = 300;
/** A block, and that more is missing from it. */
const ROOM_FOR_NOTE = 60;
const MOST_NAME = 80;

/** What a message needs, so the same works as a reply and as a direct message. */
type Card = Pick<MessageCreateOptions, "content" | "components" | "allowedMentions">;

interface Waiting {
  offer: SkillOffer;
  /** The operator asked for it. Nobody sees that card any more once it is dismissed. */
  isOwn: boolean;
  timer: ReturnType<typeof setTimeout>;
}

let service: SkillService | undefined;
const waiting = new Map<string, Waiting>();
/** How many that others asked for are on their way. */
let fetching = 0;
/** What the cards say that were answered, for a second click. */
const answered = new Map<string, string>();

/** Undefined at the end of the bot, which takes the folders of open offers along. */
export function setOfferService(skills: SkillService | undefined): void {
  for (const id of [...waiting.keys()]) discard(id);
  answered.clear();
  service = skills;
}

function drop(id: string): SkillOffer | undefined {
  const found = waiting.get(id);
  if (!found) return undefined;
  clearTimeout(found.timer);
  waiting.delete(id);
  return found.offer;
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

/** What a stranger wrote, as nothing but text: no links, no mentions, no end of the block, no line of its own. */
const asText = (text: string): string => text.replace(/`/g, "ˋ").replace(/\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}/gu, " ").trim();
const block = (text: string): string => `\`\`\`\n${text || "(nothing)"}\n\`\`\``;

export const shortCommit = (commit: string): string => commit.slice(0, 7);

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function replacing({ source }: NonNullable<SkillOffer["replaces"]>): string {
  if (source.type === "bundled") return "It is used **in place of the one that comes with the bot**.";
  return `It takes the place of the one you have (${wasFrom(source)}). The folder of that one is kept in \`data/skills/.replaced\`.`;
}

function wasFrom(source: SkillSource): string {
  if (source.type !== "github") return source.type === "upload" ? "an uploaded file" : "made on this machine";
  try {
    const { owner, repo } = parseGitHubAddress(source.url);
    return `${owner}/${repo}${source.commit ? ` at ${shortCommit(source.commit)}` : ""}${source.changed ? ", changed since" : ""}`;
  } catch {
    return "GitHub";
  }
}

/** Leads to the commit, not to a branch: that can say something else by the time somebody reads it. */
function linkTo({ owner, repo, folder, commit }: SkillOffer): string {
  const link = `https://github.com/${owner}/${repo}/tree/${commit}`;
  const whole = `${link}/${folder.split("/").map(encodeURIComponent).join("/")}`;
  return folder && whole.length <= MOST_LINK ? whole : link;
}

/** As many names as there is room for, each on its line, and how many are missing. */
function fileList(files: SkillOffer["files"], room: number): string {
  const names = files.map(({ path }) => asText([...path].slice(0, MOST_NAME).join("")) + (path.length > MOST_NAME ? "…" : ""));
  const shown = names.reduce<string[]>((all, name) => (all.length < names.length && [...all, name].join("\n").length <= room ? [...all, name] : all), []);
  return (shown.length > 0 ? block(shown.join("\n")) : "") + (shown.length < names.length ? `\n…and **${names.length - shown.length} more**, see the link.` : "");
}

/** All of it, if it fits. If not, it says so: every agent will read the rest too. */
function aboutItself(description: string, room: number): string {
  const text = asText(description);
  const shown = [...text].reduce((all, sign) => (all.length + sign.length <= room ? all + sign : all), "");
  return block(shown) + (shown.length < text.length ? `\n…and **${text.length - shown.length} more characters**, see the link.\n` : "");
}

export function offerText(offer: SkillOffer, askedBy: string): string {
  const { name, owner, repo, commit, committedAt, isOnlyNumber, files, description, replaces } = offer;
  const first = [
    `**Install the skill \`${name}\`?** Asked for by ${askedBy}.`,
    `From **${owner}/${repo}**, commit [\`${shortCommit(commit)}\`](<${linkTo(offer)}>) of <t:${Math.floor(committedAt.getTime() / 1000)}:D>.`,
    ...(isOnlyNumber ? ["⚠️ **This commit can be from anybody.** It is not the newest one of a branch, and GitHub shows commits of other people's copies under the same address. Its page says when it belongs to no branch."] : []),
    "It says about itself:",
  ].join("\n");
  const size = `${files.length} file${files.length === 1 ? "" : "s"}, ${sizeOf(bytesOf(files))}:`;
  const last = [
    "",
    "⚠️ **Nobody has checked it.** Agents do what a skill says, with everything this bot can reach. Read its files first.",
    ...(replaces ? [replacing(replaces)] : []),
  ].join("\n");
  const room = MOST_CHARS - first.length - size.length - last.length - 2 * ROOM_FOR_NOTE;
  const about = aboutItself(description, room);
  return first + about + size + fileList(files, room - about.length) + last;
}

function cardOf(id: string, offer: SkillOffer, askedBy: string): Card {
  const button = (what: string, label: string, style: ButtonStyle.Primary | ButtonStyle.Secondary) => ({ type: ComponentType.Button as const, custom_id: `${PREFIX}${id}:${what}`, label, style });
  return {
    content: offerText(offer, askedBy),
    components: [{ type: ComponentType.ActionRow, components: [button("no", "Not now", ButtonStyle.Secondary), button("yes", "Install", ButtonStyle.Primary)] }],
    allowedMentions: { parse: [] },
  };
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

/**
 * The skill as it is now, with buttons for whoever decides. Throws with a reason people can
 * read, also when `send` does: then nobody is asked and nothing waits.
 */
export async function offerSkill(request: SkillInstallGitHub, askedBy: string, isOwn: boolean, send: (card: Card) => Promise<unknown>): Promise<void> {
  if (!service) throw new Error("Skills are not available");
  const open = () => [...waiting].filter(([, one]) => one.isOwn === isOwn).map(([id]) => id);
  if (!isOwn && open().length + fetching >= MOST_OPEN) throw new Error(`${MOST_OPEN} skills are waiting for the operator's answer already`);
  let offer: SkillOffer;
  fetching += isOwn ? 0 : 1;
  try {
    offer = await service.offerFromGitHub(request);
  } finally {
    fetching -= isOwn ? 0 : 1;
  }
  // The operator is never locked out: one more of their own takes the place of the oldest.
  const [oldest] = open();
  if (oldest && open().length >= MOST_OPEN) discard(oldest);
  const id = randomBytes(6).toString("hex");
  const timer = setTimeout(() => discard(id), KEPT_MS);
  timer.unref();
  waiting.set(id, { offer, isOwn, timer });
  try {
    await send(cardOf(id, offer, askedBy));
  } catch (err) {
    discard(id);
    throw err;
  }
}

function discard(id: string): void {
  const offer = drop(id);
  if (offer) service?.discard(offer);
}

/** Ask the operator in a direct message. */
export async function askOperator(client: Pick<Client, "users">, request: SkillInstallGitHub, askedBy: string): Promise<void> {
  const { operatorUserId } = getAppConfig().discord;
  if (!operatorUserId) throw new Error("There is no operator to ask: set discord.operatorUserId in data/config.json");
  await offerSkill(request, askedBy, false, async (card) => {
    try {
      await (await client.users.fetch(operatorUserId)).send(card);
    } catch (err) {
      throw new Error(`The operator could not be asked: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

/** The operator. Without one, whoever may use the bot. */
export const mayDecide = (userId: string): boolean => {
  const { operatorUserId } = getAppConfig().discord;
  return !operatorUserId || userId === operatorUserId;
};

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

export const isSkillOfferId = (customId: string): boolean => customId.startsWith(PREFIX);

/** `note`: a line about conversations that run. */
export async function handleSkillOffer(click: ButtonInteraction, note: () => string): Promise<void> {
  if (!mayDecide(click.user.id)) {
    await click.reply({ content: "Only the operator of this bot decides that.", ephemeral: true });
    return;
  }
  const [id = "", what] = click.customId.slice(PREFIX.length).split(":");
  const offer = drop(id);
  if (offer) {
    answered.set(id, answerTo(offer, what === "yes", note));
    if (answered.size > MOST_ANSWERED) answered.delete(answered.keys().next().value!);
  }
  // The second of two clicks says the same as the first.
  const content = answered.get(id) ?? "This is over: it is older than a day, I restarted since, or you asked for many others. Ask for the skill again.";
  await click.update({ content, components: [], allowedMentions: { parse: [] } });
}

/** Does it, and says what came of it. */
function answerTo(offer: SkillOffer, isYes: boolean, note: () => string): string {
  const { name, owner, repo, commit } = offer;
  if (!isYes) {
    service?.discard(offer);
    return `Not installed: \`${name}\` from ${owner}/${repo}.`;
  }
  try {
    if (!service) throw new Error("Skills are not available");
    const { skill, keptIn } = service.accept(offer);
    log.info("Skill installed", { name, repository: `${owner}/${repo}`, commit });
    return (
      `✅ Installed \`${name}\` from ${owner}/${repo} at \`${shortCommit(commit)}\`.` +
      (keptIn ? ` The folder of the one before is \`data/skills/.replaced/${basename(keptIn)}\`.` : "") +
      (skill.enabled ? "" : " It is still disabled: `/skills enable` turns it on.") + note()
    );
  } catch (err) {
    log.error("A skill could not be installed", err, { name, commit });
    return `\`${name}\` could not be installed: ${err instanceof Error ? err.message : String(err)}`;
  }
}
