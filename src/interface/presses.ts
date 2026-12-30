// ---------------------------------------------------------------------------
// Buttons and menus of apps
//
// Somebody uses one, the app hears of it as an event, and its answer goes back to that
// person. The bot decides who may use it and does nothing else with it: no agent hears of
// it. What a button does is in the app, so it has to be ready for the same one twice.
// ---------------------------------------------------------------------------

import {
  LabelBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type Interaction, type ModalSubmitInteraction, type StringSelectMenuInteraction,
} from "discord.js";
import { createLogger } from "../logging/logger.js";
import { coversPlace, type Whereabouts } from "../shared/apps.js";
import type { EventLog } from "./events.js";
import { roleOf, type Role } from "./message-view.js";
import { isAppCustomId, MAX_TYPED, messageSchema, readCustomId, type MessageSpec } from "./message-spec.js";
import { getMessageByNumber, noteSeen, type AppMessage } from "./message-store.js";
import type { Outbox } from "./outbox.js";
import { appWith, placeOf, Refusal } from "./request.js";

const log = createLogger("apps");

/** How long the app has. The person sees nothing happen meanwhile. */
const ANSWER_MS = 30_000;
const TEXT_FIELD = "text";
/** For a button nobody knows anything about. */
const GONE = "This does not work any more.";

export type Press = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

export interface PressAnswer {
  /** Shown to the person who pressed, or to everybody. */
  text?: string;
  everyone: boolean;
  /** Nothing of this message can be used any more. */
  close: boolean;
}

interface Waiting {
  /** The app has answered, and that is being shown. */
  isAnswered: boolean;
  app: string;
  message: AppMessage;
  press: Press;
  timer: NodeJS.Timeout;
}

/** `allowed` is everybody who may use the bot, the operator included. */
function isFor(list: MessageSpec["for"], userId: string, role: Role): boolean {
  return list.some((who) => who === userId || who === "anyone" || who === role || (who === "allowed" && role === "operator"));
}

const ALREADY_ACKNOWLEDGED = 40060;

/** discord.js asks again when no answer comes, and then hears that it was done the first time. */
async function acknowledge(press: Press): Promise<void> {
  try {
    await press.deferUpdate();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== ALREADY_ACKNOWLEDGED) throw err;
    press.deferred = true;
  }
}

const whisper = (text: string) => ({ content: text, ephemeral: true, allowedMentions: { parse: [] } });

export class Presses {
  /** By the id of the press. */
  private readonly waiting = new Map<string, Waiting>();

  constructor(private readonly events: EventLog, private readonly outbox: Outbox, private readonly answerMs = ANSWER_MS) {}

  /** Discord wants to hear something within three seconds, so nothing here waits for the app before that. */
  async handle(press: Press): Promise<void> {
    const found = this.find(press);
    if ("closed" in found) return void (await press.reply(whisper(found.closed)));
    const { message, where, control } = found;
    const role = roleOf(press.user.id, press.client.user?.id);
    const { notices } = message.spec;
    if (!isFor(message.spec.for, press.user.id, role)) return void (await press.reply(whisper(notices.notYours)));

    const ask = message.spec.buttons.find(({ id }) => id === control)?.ask;
    if (ask && press.isButton()) return void (await press.showModal(textBox(press, ask)));
    if ([...this.waiting.values()].some((one) => one.message.n === message.n)) {
      return void (await press.reply(whisper(notices.busy)));
    }

    this.wait(message, press);
    try {
      await acknowledge(press);
    } catch (err) {
      this.take(press.id);
      throw err; // Discord tells the person that it failed, so the app must not hear of it
    }
    try {
      this.events.tell(message.app, where, {
        type: "pressed",
        press: press.id,
        until: new Date(Date.now() + this.answerMs).toISOString(),
        message: { id: press.message!.id, sentBy: { app: message.app, id: message.id } },
        control,
        ...(press.isStringSelectMenu() ? { picked: press.values } : {}),
        ...(press.isModalSubmit() ? { text: press.fields.getTextInputValue(TEXT_FIELD).trim() } : {}),
        by: { id: press.user.id, name: press.user.globalName ?? press.user.username, role },
      });
    } catch (err) {
      this.take(press.id);
      await press.followUp(whisper(notices.noAnswer));
      throw err;
    }
    log.info("Told an app of a click", { app: message.app, message: message.id, control, userId: press.user.id });
  }

  /** The app says what came of it. Until that is done no other click on the message counts. */
  async answer(app: string, id: string, { text, everyone, close }: PressAnswer): Promise<void> {
    const found = this.waiting.get(id);
    if (!found || found.app !== app || found.isAnswered) throw new Refusal(410, "nobody waits for this any more");
    clearTimeout(found.timer);
    this.waiting.set(id, { ...found, isAnswered: true });
    const { press, message } = found;
    const problems: string[] = [];
    const attempt = async (what: string, action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (err) {
        log.warn(`Could not show what an app answered to a click: ${what}`, { app, message: message.id, error: String(err) });
        problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    try {
      const { control } = readCustomId(press.customId)!;
      if (close) await attempt("the buttons still look as if they worked", () => this.outbox.close(message, control, (components) => press.editReply({ components: components as never })));
      if (text) await attempt("the text", () => (everyone ? this.say(app, press, text) : press.followUp(whisper(text))));
    } finally {
      this.take(id);
    }
    if (problems.length > 0) throw new Refusal(502, `your answer counts, but not all of it could be shown. ${problems.join("; ")}`);
  }

  /** A message of the app like any other, so it does not appear twice and says whose it is. */
  private async say(app: string, press: Press, text: string): Promise<void> {
    const channelId = press.channelId!;
    const spec = messageSchema.parse({ place: placeOf(channelId), text });
    await this.outbox.put(app, `press-${press.id}`, spec, press.channel ?? (await press.client.channels.fetch(channelId)));
  }

  stop(): void {
    for (const id of [...this.waiting.keys()]) this.take(id);
  }

  /** The message and the app, while both still are what they were. Otherwise what to say. */
  private find(press: Press): { message: AppMessage; where: Whereabouts; control: string } | { closed: string } {
    const { n, control } = readCustomId(press.customId) ?? {};
    const here = press.message?.id;
    // Somebody can be faster than Discord's answer to whoever posted it.
    if (n !== undefined && here && press.channelId) noteSeen(n, here, press.channelId);
    const message = n === undefined ? undefined : getMessageByNumber(n);
    // Another database can have given the number to another message.
    if (!message || !control || message.messageId !== here) return { closed: GONE };
    const { buttons, menus, notices } = message.spec;
    const { closed } = notices;
    if (message.used !== null || ![...buttons, ...menus].some(({ id }) => id === control)) return { closed };
    const app = appWith(message.app, "chat");
    const { channel, channelId, guildId } = press;
    const where = { id: channelId ?? "", parentId: channel?.isThread() ? channel.parentId : null, guildId };
    return app && coversPlace(app, where) ? { message, where, control } : { closed };
  }

  private wait(message: AppMessage, press: Press): void {
    const timer = setTimeout(() => {
      this.take(press.id);
      log.warn("An app did not answer a click", { app: message.app, message: message.id });
      press.followUp(whisper(message.spec.notices.noAnswer)).catch(() => {});
    }, this.answerMs);
    timer.unref?.();
    this.waiting.set(press.id, { app: message.app, message, press, timer, isAnswered: false });
  }

  private take(id: string): void {
    clearTimeout(this.waiting.get(id)?.timer);
    this.waiting.delete(id);
  }
}

function textBox(press: ButtonInteraction, ask: string): ModalBuilder {
  const label = "label" in press.component ? press.component.label : null;
  const input = new TextInputBuilder().setCustomId(TEXT_FIELD).setStyle(TextInputStyle.Paragraph).setMaxLength(MAX_TYPED).setRequired(true);
  return new ModalBuilder()
    .setCustomId(press.customId)
    .setTitle((label ?? ask).slice(0, 45))
    .addLabelComponents(new LabelBuilder().setLabel(ask).setTextInputComponent(input));
}

let current: Presses | undefined;
export function setPresses(presses: Presses | undefined): void {
  current = presses;
}

/** The use of something on an app's message. Undefined for every other interaction. */
export function appPress(interaction: Interaction): Press | undefined {
  const isPress = interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit();
  return isPress && isAppCustomId(interaction.customId) ? interaction : undefined;
}

export async function handleAppPress(press: Press): Promise<void> {
  if (current) return current.handle(press);
  await press.reply(whisper("The bot is starting. Try again in a moment."));
}
