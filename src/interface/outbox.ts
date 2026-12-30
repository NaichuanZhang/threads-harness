// ---------------------------------------------------------------------------
// Messages that apps post
//
// The app names each with an id of its own and says what it should be. The first time it
// is posted, and later it is changed to that. So the app can say it again whenever it is
// not sure: nothing arrives twice. Where Discord cannot say whether something arrived, that
// is what the app is told, and it is not posted again.
// ---------------------------------------------------------------------------

import { existsSync } from "node:fs";
import { ChannelType, MessageFlags } from "discord.js";
import { isMissingPermission } from "../agent/discord-errors.js";
import { registerBotThread } from "../bot/messages.js";
import { createLogger } from "../logging/logger.js";
import { contentOf, hasControls, hasSameControls, isSame, rowsOf, whatIsFixed, type MessageSpec } from "./message-spec.js";
import { addAppMessage, getMessage, saveMessage, type AppMessage } from "./message-store.js";
import { isRefusal } from "./places.js";
import { Refusal } from "./request.js";

const log = createLogger("apps");

/** Discord knows a nonce for "a few minutes". Within this long the same message can be sent again, and there is still only one. */
const NONCE_MS = 2 * 60_000;
const UNKNOWN_MESSAGE = 10008;
const HAS_A_THREAD = 160004;

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
const isForum = ({ type }: { type: ChannelType }): boolean => type === ChannelType.GuildForum || type === ChannelType.GuildMedia;

function reasonOf(err: unknown): string {
  if (isMissingPermission(err)) return "the bot does not have the permission for this there";
  return `Discord refused it: ${err instanceof Error ? err.message : String(err)}`;
}

export class Outbox {
  /** What is on its way, by app and id. The next one waits: two at once would both be the first. */
  private readonly running = new Map<string, Promise<unknown>>();

  /** `channel`: the place, as Discord has it now. */
  put(app: string, id: string, spec: MessageSpec, channel: any): Promise<AppMessage> {
    return this.inTurn(app, id, async () => {
      const before = getMessage(app, id);
      if (!before) return this.send(this.begin(app, id, spec, channel), channel);
      if (before.state === "deleted") throw new Refusal(410, "somebody deleted this message; a new one needs another id");
      if (before.state === "sending") return this.sendAgain(before, spec, channel);
      if (before.state === "failed") {
        checkPlace(spec, channel);
        return this.send(saveMessage({ ...before, spec, state: "sending", error: null, at: Date.now() }), channel);
      }
      return this.change(before, spec, channel);
    });
  }

  /** No button of it works from now on. `edit` shows that. */
  async close(message: AppMessage, used: string, edit: (rows: object[]) => Promise<unknown>): Promise<void> {
    await this.inTurn(message.app, message.id, async () => {
      const now = getMessage(message.app, message.id);
      if (!now) return;
      saveMessage({ ...now, used, at: Date.now() });
      await edit(rowsOf(now.spec, now.n, used));
    });
  }

  private async inTurn<T>(app: string, id: string, action: () => Promise<T>): Promise<T> {
    const key = `${app}/${id}`;
    const before = this.running.get(key);
    const mine = (async () => {
      await before?.catch(() => {});
      return action();
    })();
    this.running.set(key, mine);
    try {
      return await mine;
    } finally {
      if (this.running.get(key) === mine) this.running.delete(key);
    }
  }

  private begin(app: string, id: string, spec: MessageSpec, channel: any): AppMessage {
    checkPlace(spec, channel);
    return addAppMessage(app, id, spec);
  }

  /** The bot does not know what came of it: Discord did not answer, or the bot ended in the middle. */
  private async sendAgain(before: AppMessage, spec: MessageSpec, channel: any): Promise<AppMessage> {
    const hasNonce = !isForum(channel) && Date.now() - before.at < NONCE_MS;
    if (!hasNonce || !isSame(before.spec, spec)) throw unsure(false);
    return this.send(before, channel);
  }

  private async send(message: AppMessage, channel: any): Promise<AppMessage> {
    const { spec, n, nonce } = message;
    const payload = {
      content: contentOf(spec),
      allowedMentions: { users: spec.mention, repliedUser: false },
      ...(spec.files.length > 0 ? { files: spec.files } : {}),
      ...(spec.silent ? { flags: MessageFlags.SuppressNotifications } : {}),
      ...(hasControls(spec) ? { components: rowsOf(spec, n) } : {}),
    };
    try {
      if (isForum(channel)) {
        const post = await channel.threads.create({ name: spec.thread, message: payload });
        registerBotThread(post.id);
        return saveMessage({ ...message, state: "sent", messageId: post.id, threadId: post.id });
      }
      const reply = spec.replyTo ? { reply: { messageReference: spec.replyTo, failIfNotExists: true } } : {};
      const sent = await channel.send({ ...payload, ...reply, nonce, enforceNonce: true });
      return await this.openThread(saveMessage({ ...message, state: "sent", messageId: sent.id }), channel);
    } catch (err) {
      if (err instanceof Refusal) throw err;
      if (!isRefusal(err) && codeOf(err) === undefined) log.warn("Discord did not say whether a message arrived", { app: message.app, id: message.id, error: String(err) });
      throw this.failed(message, err, !isForum(channel));
    }
  }

  /** Discord's no is final. Anything else, a timeout or an error of its own, says nothing. */
  private failed(message: AppMessage, err: unknown, canRepeat: boolean): Refusal {
    const status = (err as { status?: number } | null)?.status ?? 0;
    if (status < 400 || status >= 500) return unsure(canRepeat);
    const error = reasonOf(err);
    saveMessage({ ...message, state: "failed", error });
    return new Refusal(502, error, { state: "failed" });
  }

  /** On the message that is there. A thread has the id of its message, so there cannot be two. */
  private async openThread(message: AppMessage, channel: any): Promise<AppMessage> {
    const { spec, messageId } = message;
    if (!spec.thread || message.threadId) return message;
    try {
      const thread = await channel.threads.create({ name: spec.thread, startMessage: messageId });
      registerBotThread(thread.id);
    } catch (err) {
      if (codeOf(err) !== HAS_A_THREAD) {
        throw new Refusal(isRefusal(err) ? 502 : 503, `the message is there, but not its thread: ${reasonOf(err)}. Send it again to have it opened`, { state: "sent", message: messageId });
      }
      registerBotThread(messageId!);
    }
    return saveMessage({ ...message, threadId: messageId });
  }

  private async change(before: AppMessage, spec: MessageSpec, channel: any): Promise<AppMessage> {
    const fixed = whatIsFixed(before.spec, spec);
    if (fixed) throw new Refusal(409, `there is a message with this id already, and its "${fixed}" cannot change`);
    if (isSame(before.spec, spec)) return this.openThread(before, channel);
    // Buttons that were used stay as they are, until the app has other ones.
    const used = hasSameControls(before.spec, spec) ? before.used : null;
    // The first message of a forum post is in the post.
    const where = isForum(channel) ? await channel.threads.fetch(before.threadId) : channel;
    try {
      await where.messages.edit(before.messageId, {
        content: contentOf(spec), components: rowsOf(spec, before.n, used), allowedMentions: { users: spec.mention, repliedUser: false },
      });
    } catch (err) {
      if (codeOf(err) === UNKNOWN_MESSAGE) {
        saveMessage({ ...before, state: "deleted" });
        throw new Refusal(410, "somebody deleted this message; a new one needs another id");
      }
      throw new Refusal(isRefusal(err) ? 502 : 503, isRefusal(err) ? reasonOf(err) : "Discord does not answer; send it again", { state: "sent" });
    }
    return this.openThread(saveMessage({ ...before, spec, used, at: Date.now() }), channel);
  }
}

const unsure = (canRepeat: boolean): Refusal =>
  new Refusal(
    503,
    canRepeat
      ? "Discord did not say whether it arrived. Send the same again within two minutes: it does not arrive twice"
      : "nobody knows whether it arrived. Look in the thread; what is missing needs another id",
    { state: "unsure" },
  );

/** What is wrong with it for this kind of place. */
function checkPlace({ thread, files, replyTo }: MessageSpec, channel: any): void {
  if (isForum(channel) && !thread) throw new Refusal(400, 'a forum has posts only: give the message a "thread" with the name of the post');
  if (isForum(channel) && replyTo) throw new Refusal(400, "a forum has no messages to reply to");
  if (thread && (channel.isThread() || channel.isDMBased())) throw new Refusal(400, "a thread can only be opened in a channel");
  if (!isForum(channel) && !channel.isTextBased()) throw new Refusal(400, "nobody can write there");
  const missing = files.filter((file) => !existsSync(file));
  if (missing.length > 0) throw new Refusal(400, `there is no such file: ${missing.join(", ")}`);
}
