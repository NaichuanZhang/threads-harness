// ---------------------------------------------------------------------------
// A skill from GitHub waits for the operator
//
// A skill tells agents with a shell what to do, so one from a stranger is as good as a
// program of theirs. Whoever asks for one, a person or an agent over the control socket,
// the operator sees what it is and decides. That stops mistakes and an agent that was
// talked into it. It is no wall: an agent with a shell can write the folder itself.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { ButtonStyle, ComponentType, type ButtonInteraction, type Client, type MessageCreateOptions } from "discord.js";
import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";
import { bytesOf } from "../skills/github.js";
import type { SkillService } from "../skills/service.js";
import type { Skill, SkillInstallGitHub, SkillOffer, SkillSource } from "../skills/types.js";

const log = createLogger("skills");

const PREFIX = "skill-offer:";
const KEPT_MS = 24 * 60 * 60_000;
/** Each has a folder of up to 20 MB, and is a message to the operator. */
const MOST_OPEN = 10;
const SHOWN_FILES = 15;
const SHOWN_CHARS = 500;

/** What a message needs, so the same works as a reply and as a direct message. */
type Card = Pick<MessageCreateOptions, "content" | "components" | "allowedMentions">;

interface Waiting {
  offer: SkillOffer;
  timer: ReturnType<typeof setTimeout>;
}

let service: SkillService | undefined;
const waiting = new Map<string, Waiting>();

/** Undefined at the end of the bot, which takes the folders of open offers along. */
export function setOfferService(skills: SkillService | undefined): void {
  for (const id of [...waiting.keys()]) discard(id);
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

/** What a stranger wrote, as nothing but text: no links, no mentions, no end of the block. */
const asText = (text: string): string => `\`\`\`\n${text.replace(/`/g, "ˋ").replace(/\p{Cc}|\p{Cf}/gu, " ").trim().slice(0, SHOWN_CHARS) || "(nothing)"}\n\`\`\``;

export const shortCommit = (commit: string): string => commit.slice(0, 7);

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function wasFrom(source: SkillSource): string {
  if (source.type !== "github") return source.type === "upload" ? "an uploaded file" : "made on this machine";
  return `${source.url}${source.commit ? ` at ${shortCommit(source.commit)}` : ""}`;
}

/** Links to the commit, not to a branch: that can say something else by the time somebody reads it. */
const linkTo = ({ owner, repo, folder, commit }: SkillOffer): string => encodeURI(`https://github.com/${owner}/${repo}/tree/${commit}${folder ? `/${folder}` : ""}`);

export function offerText(offer: SkillOffer, askedBy: string): string {
  const { name, owner, repo, commit, committedAt, files, description, replaces } = offer;
  const shown = files.slice(0, SHOWN_FILES).map(({ path }) => path);
  const others = files.length - shown.length;
  return [
    `**Install the skill \`${name}\`?** Asked for by ${askedBy}.`,
    `From **${owner}/${repo}**, commit [\`${shortCommit(commit)}\`](<${linkTo(offer)}>) of <t:${Math.floor(committedAt.getTime() / 1000)}:D>.`,
    `It says about itself:${asText(description)}` + `${files.length} file${files.length === 1 ? "" : "s"}, ${sizeOf(bytesOf(files))}:${asText([...shown, ...(others > 0 ? [`and ${others} more`] : [])].join("\n"))}`,
    "⚠️ **Nobody has checked it.** Agents do what a skill says, with everything this bot can reach. Read its files first.",
    ...(replaces ? [`It takes the place of the skill of that name you have (${wasFrom(replaces)}). That one's folder is kept in \`data/skills-replaced\`.`] : []),
  ].join("\n");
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

/** The skill as it is now, with buttons for whoever decides. Throws with a reason people can read. */
export async function offerSkill(request: SkillInstallGitHub, askedBy: string): Promise<Card> {
  if (!service) throw new Error("Skills are not available");
  if (waiting.size >= MOST_OPEN) throw new Error(`${MOST_OPEN} skills are waiting for an answer already`);
  const offer = await service.offerFromGitHub(request);
  const id = randomBytes(6).toString("hex");
  const timer = setTimeout(() => discard(id), KEPT_MS);
  timer.unref();
  waiting.set(id, { offer, timer });
  return cardOf(id, offer, askedBy);
}

function discard(id: string): void {
  const offer = drop(id);
  if (offer) service?.discard(offer);
}

/** Ask the operator in a direct message. Throws when that does not work: then nobody is asked. */
export async function askOperator(client: Pick<Client, "users">, request: SkillInstallGitHub, askedBy: string): Promise<void> {
  const { operatorUserId } = getAppConfig().discord;
  if (!operatorUserId) throw new Error("There is no operator to ask: set discord.operatorUserId in data/config.json");
  const card = await offerSkill(request, askedBy);
  try {
    await (await client.users.fetch(operatorUserId)).send(card);
  } catch (err) {
    discard(offerIdOf(card));
    throw new Error(`The operator could not be asked: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const offerIdOf = ({ components }: Card): string => /skill-offer:([0-9a-f]+):/.exec(JSON.stringify(components))?.[1] ?? "";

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
  const close = (content: string) => click.update({ content, components: [], allowedMentions: { parse: [] } });
  if (!offer) return void (await close("This is over: it was answered, is older than a day, or I restarted since. Ask for the skill again."));
  if (what !== "yes") {
    service?.discard(offer);
    return void (await close(`Not installed: \`${offer.name}\` from ${offer.owner}/${offer.repo}.`));
  }
  let skill: Skill;
  try {
    if (!service) throw new Error("Skills are not available");
    skill = service.accept(offer);
  } catch (err) {
    log.error("A skill could not be installed", err, { name: offer.name, commit: offer.commit });
    return void (await close(`\`${offer.name}\` could not be installed: ${err instanceof Error ? err.message : String(err)}`));
  }
  log.info("Skill installed", { name: skill.name, repository: `${offer.owner}/${offer.repo}`, commit: offer.commit });
  await close(
    `✅ Installed \`${skill.name}\` from ${offer.owner}/${offer.repo} at \`${shortCommit(offer.commit)}\`.` +
      (skill.enabled ? "" : " It is still disabled: `/skills enable` turns it on.") + note(),
  );
}
