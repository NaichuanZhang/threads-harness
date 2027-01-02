// The request_key tool: a card in the thread, a pop-up that only the operator can send in
// (bot/keys.ts), and the key in the box. The value is never in here: what the agent hears,
// and what the database keeps, is that it was given.

import { ButtonStyle, ComponentType } from "discord.js";
import { allKeys, nameProblem } from "../keys/box.js";
import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";
import { createQuestion, getQuestion, KEY_QUESTION, MAX_WAIT_SECONDS, postAndWait } from "./questions.js";

const log = createLogger("agent");

export const KEY_PREFIX = "key:";
export const GIVEN = "given";
export const DECLINED = "declined";
const MOST_WHY = 600;

type Card = { id: string; edit(payload: unknown): Promise<unknown> };
type Client = { channels: { fetch(id: string): Promise<unknown> } };

export const inEnvironment = (name: string): string => `It is in your environment as $${name}. Use it from there, and never print it`;

const fromTheNextMessageOn = (name: string): string => `It is saved. Your programs have it as $${name} from the next message on, so end your turn now and ask them to write "continue"`;

const embed = (name: string, why: string, footer: string) => ({ color: 0x5865f2, title: "🔑 A key is needed", description: `\`${name}\`\n${why}`, footer: { text: footer } });

const openCard = (name: string, why: string, id: string, footer: string) => ({
  embeds: [embed(name, why, footer)],
  components: [{
    type: ComponentType.ActionRow,
    components: [
      { type: ComponentType.Button, style: ButtonStyle.Primary, label: "Enter the key", custom_id: `${KEY_PREFIX}ask:${name}:${id}` },
      { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "Not now", custom_id: `${KEY_PREFIX}no:${name}:${id}` },
    ],
  }],
});

/** Without buttons. */
export const closedCard = (name: string, why: string, footer: string) => ({ embeds: [embed(name, why, footer)], components: [] });

const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

/** Why there is nothing to ask. */
function notAsked(name: string, input: Record<string, unknown>): Record<string, unknown> | undefined {
  const problem = nameProblem(name);
  if (problem) return { error: problem };
  const known = allKeys()[name];
  if (known && !known.agents) return { error: `The operator has given ${name} to the bot only. Say what you would need it for, and leave it to them` };
  if (input.replace !== true) {
    if (input.has_key === true) return { already_there: true, note: `${inEnvironment(name)}. If the service refuses it, ask again with replace` };
    if (known) return { already_there: true, note: fromTheNextMessageOn(name) };
  }
  const operator = getAppConfig().discord.operatorUserId;
  if (!operator) return { error: "Nobody is the operator of this bot, so nobody can give a key. Say which one is missing" };
  if (input.is_aside === true) return { error: `This is a side question, where no key can be given. Say in your answer that ${name} is missing` };
  if (input.dm_user_id && input.dm_user_id !== operator) return { error: `Only the operator of this bot can give a key, and they do not see this DM. Say that ${name} is missing` };
  return undefined;
}

export async function askKey(client: Client, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const name = String(input.name ?? "").trim();
  const refused = notAsked(name, input);
  if (refused) return refused;
  const why = cut(String(input.why ?? "").trim(), MOST_WHY);
  const channelId = String(input.channel_id);
  const channel = (await client.channels.fetch(channelId)) as { send?(payload: unknown): Promise<Card> } | null;
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  const operator = getAppConfig().discord.operatorUserId!;
  const question = createQuestion({ channelId, userId: operator, question: `${KEY_QUESTION}${name}: ${why}` });
  const post = () => channel.send!({
    ...openCard(name, why, question.id, "Only the operator can enter it. It goes into the bot's key box, not into this chat"),
    content: `<@${operator}>`, // a mention in an embed does not notify
    allowedMentions: { users: [operator] },
  });
  const { card, answer } = await postAndWait(question, post, { waitSeconds: MAX_WAIT_SECONDS, askedFrom: channelId, forKey: name });
  const show = (changed: object) => card.edit(changed).catch((err: unknown) => log.warn("Could not change the card for a key", { error: err instanceof Error ? err.message : String(err) }));
  if (answer?.answer === GIVEN) {
    await show(closedCard(name, why, "✅ Given")); // it can have been given to another card, or with /keys
    return { given: true, note: input.takes_keys === true ? inEnvironment(name) : fromTheNextMessageOn(name) };
  }
  // Whoever pressed a button has had the card changed with it.
  if (answer) return { given: false, note: "They do not want to give it now. Do what works without it, and say what does not" };
  const isCancelled = getQuestion(question.id)?.status === "cancelled";
  const next = isCancelled ? closedCard(name, why, "⏹️ Cancelled") : openCard(name, why, question.id, "⏳ Nobody waits any more, but you can still enter it: the work goes on then");
  await show(next);
  return isCancelled
    ? { given: false, note: "This was cancelled. Stop and wait for the next message." }
    : { given: false, note: "Not given yet, or they wrote a message instead, which comes to you next. The card stays, and you get a message here once the key is there. So do not wait and do not ask again: do what works without it, say what is waiting for it, and end your turn" };
}
