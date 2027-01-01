// ---------------------------------------------------------------------------
// Messages that apps post
//
// The app names each with an id of its own and says what it should be. The first time it
// is posted, and later it is changed to that. So the app can say it again whenever it is
// not sure: nothing arrives twice. Where Discord cannot say whether something arrived, that
// is what the app is told, and it is not posted again.
// ---------------------------------------------------------------------------

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { MessageFlags } from "discord.js";
import { registerBotThread } from "../bot/messages.js";
import { createLogger } from "../logging/logger.js";
import { isForum, uploadLimitBytes } from "../shared/discord-utils.js";
import { InTurn } from "./in-turn.js";
import { contentOf, hasControls, hasSameControls, isSame, rowsOf, whatIsFixed, type MessageSpec } from "./message-spec.js";
import { addAppMessage, adoptMessage, findPosted, getMessage, saveMessage, type AppMessage } from "./message-store.js";
import { isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { Refusal } from "./request.js";

const log = createLogger("apps");

/** Discord knows a nonce for "a few minutes". Within this long the same message can be sent again, and there is still only one. */
const NONCE_MS = 2 * 60_000;
/** How often it is sent under its nonce before the app is told that nobody knows. */
const TRIES = 3;
const PAUSE_MS = 500;

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;
const THREAD_IS_ARCHIVED = 50083;
const HAS_A_THREAD = 160004;

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
const isGone = (err: unknown): boolean => [UNKNOWN_CHANNEL, UNKNOWN_MESSAGE].includes(codeOf(err) as number);

type File = { attachment: Buffer; name: string };

export class Outbox {
  private readonly inTurn = new InTurn();

  constructor(private readonly discord: Poster) {}

  /** `channel`: the place, as Discord has it now. */
  put(app: string, id: string, spec: MessageSpec, channel: any): Promise<AppMessage> {
    return this.inTurn.run(app, id, async () => {
      const before = getMessage(app, id);
      if (before?.state === "deleted") throw deleted();
      if (before?.state === "sent") return this.change(before, spec, channel);
      if (before?.state === "sending") return this.sendAgain(before, spec, channel);
      const files = prepare(spec, channel);
      const message = before ? saveMessage({ ...before, spec, state: "sending", error: null, at: Date.now() }) : addAppMessage(app, id, spec);
      return this.send(message, files, channel, false);
    });
  }

  /** A message of the bot that no app has is this app's from now on, and says this. */
  adopt(app: string, id: string, spec: MessageSpec, channel: any, messageId: string): Promise<AppMessage> {
    return this.inTurn.run(app, id, async () => {
      const taken = findPosted(messageId);
      if (taken && (taken.app !== app || taken.id !== id)) throw new Refusal(409, `the app "${taken.app}" has this message already, as "${taken.id}"`);
      const mine = getMessage(app, id) ?? adoptMessage(app, id, spec, messageId, channel.id);
      if (mine.messageId !== messageId) throw new Refusal(409, "there is another message with this id already");
      if (mine.state === "deleted") throw deleted();
      // Its files stay: an app cannot give it any, and could not bring them back.
      return this.change(mine, spec, channel, mine.inDoubt ? { embeds: [] } : {});
    });
  }

  /** No button of it works from now on, also while that cannot be shown. */
  close({ app, id }: AppMessage, used: string, show: (rows: object[]) => Promise<unknown>): Promise<void> {
    return this.inTurn.run(app, id, async () => {
      const now = getMessage(app, id);
      if (!now) return;
      const closed = saveMessage({ ...now, used, inDoubt: true, at: Date.now() });
      try {
        await show(rowsOf(now.spec, now.n, used));
        saveMessage({ ...closed, inDoubt: false });
      } catch (err) {
        if (isGone(err)) saveMessage({ ...closed, state: "deleted", inDoubt: false });
        throw err;
      }
    });
  }

  /** The bot does not know what came of it: Discord did not answer, or the bot ended in the middle. */
  private async sendAgain(before: AppMessage, spec: MessageSpec, channel: any): Promise<AppMessage> {
    if (!canRepeat(before, channel) || !isSame(before.spec, spec)) throw unsure(canRepeat(before, channel));
    return this.send(before, prepare(spec, channel), channel, true);
  }

  /** `isRepeat`: it may be there already, so not even a no says that it is not. */
  private async send(message: AppMessage, files: File[], channel: any, isRepeat: boolean): Promise<AppMessage> {
    const { spec, n, nonce } = message;
    const payload = {
      content: contentOf(spec),
      allowedMentions: { users: spec.mention, repliedUser: false },
      ...(files.length > 0 ? { files } : {}),
      ...flagsOf(spec),
      ...(hasControls(spec) ? { components: rowsOf(spec, n) } : {}),
      ...(spec.replyTo ? { reply: { messageReference: spec.replyTo, failIfNotExists: true } } : {}),
      ...(isForum(channel) ? {} : { nonce, enforceNonce: true }),
    };
    let mayBeThere = isRepeat;
    for (let tries = 1; ; tries++) {
      try {
        const { id, channelId } = await this.discord.post(channel, payload, spec.thread);
        const isPost = isForum(channel);
        if (isPost) registerBotThread(id);
        return await this.openThread(saveMessage({ ...message, state: "sent", messageId: id, channelId, threadId: isPost ? id : null }), channel);
      } catch (err) {
        if (err instanceof Refusal) throw err;
        // Discord can have reported the message meanwhile (events.ts).
        const now = getMessage(message.app, message.id);
        if (now?.state === "sent") return this.openThread(now, channel);
        if (isRefusal(err)) throw this.refused(message, err, mayBeThere, canRepeat(message, channel));
        mayBeThere = true;
        log.warn("Discord did not say whether a message arrived", { app: message.app, id: message.id, error: String(err) });
        if (isForum(channel) || tries === TRIES) throw unsure(canRepeat(message, channel));
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
    }
  }

  private refused(message: AppMessage, err: unknown, mayBeThere: boolean, again: boolean): Refusal {
    if (mayBeThere) return unsure(again);
    const error = reasonOf(err);
    saveMessage({ ...message, state: "failed", error });
    return new Refusal(502, error, { state: "failed" });
  }

  /** On the message that is there. A thread has the id of its message, so there cannot be two. */
  private async openThread(message: AppMessage, channel: any): Promise<AppMessage> {
    const { spec, messageId } = message;
    if (!spec.thread || message.threadId || !messageId) return message;
    try {
      await channel.threads.create({ name: spec.thread, startMessage: messageId });
    } catch (err) {
      if (codeOf(err) !== HAS_A_THREAD) {
        throw new Refusal(isRefusal(err) ? 502 : 503, `the message is there, but not its thread: ${reasonOf(err)}. Send it again to have it opened`, { state: "sent", message: messageId });
      }
    }
    registerBotThread(messageId);
    return saveMessage({ ...message, threadId: messageId });
  }

  private async change(before: AppMessage, spec: MessageSpec, channel: any, more: object = {}): Promise<AppMessage> {
    const fixed = whatIsFixed(before.spec, spec);
    if (fixed) throw new Refusal(409, `there is a message with this id already, and its "${fixed}" cannot change`);
    if (isSame(before.spec, spec) && !before.inDoubt) return this.openThread(before, channel);
    // Buttons that were used stay as they are, until the app has other ones.
    const used = hasSameControls(before.spec, spec) ? before.used : null;
    const payload = {
      content: contentOf(spec), components: rowsOf(spec, before.n, used), allowedMentions: { users: spec.mention, repliedUser: false },
      // Nothing else can be changed of the flags.
      ...(before.spec.previews === spec.previews && !before.inDoubt ? {} : { flags: spec.previews ? 0 : MessageFlags.SuppressEmbeds }),
      ...more,
    };
    saveMessage({ ...before, inDoubt: true });
    try {
      await this.edit(channel, before, payload);
    } catch (err) {
      if (isGone(err)) {
        saveMessage({ ...before, state: "deleted", inDoubt: false });
        throw deleted();
      }
      if (!isRefusal(err)) throw new Refusal(503, "Discord did not say whether the change was made. Send it again", { state: "sent" });
      saveMessage(before);
      throw new Refusal(502, `it is there, but was not changed: ${reasonOf(err)}`, { state: "sent" });
    }
    return this.openThread(saveMessage({ ...before, spec, used, inDoubt: false, at: Date.now() }), channel);
  }

  /** Discord changes nothing in a thread that nobody has used for days, until it is opened again. */
  private async edit(channel: any, { messageId, channelId }: AppMessage, payload: object): Promise<void> {
    const at = { id: messageId!, channelId: channelId ?? channel.id };
    try {
      await this.discord.edit(channel, at, payload);
    } catch (err) {
      if (codeOf(err) !== THREAD_IS_ARCHIVED) throw err;
      await this.discord.openAgain(at.channelId);
      await this.discord.edit(channel, at, payload);
    }
  }
}

function flagsOf({ silent, previews }: MessageSpec): object {
  const flags = (silent ? MessageFlags.SuppressNotifications : 0) | (previews ? 0 : MessageFlags.SuppressEmbeds);
  return flags ? { flags } : {};
}

/** Not in a forum: a post has no nonce. */
const canRepeat = ({ at }: AppMessage, channel: any): boolean => !isForum(channel) && Date.now() - at < NONCE_MS;

const deleted = (): Refusal => new Refusal(410, "somebody deleted this message; a new one needs another id", { state: "deleted" });

const unsure = (again: boolean): Refusal =>
  new Refusal(
    503,
    again
      ? "Discord did not say whether it arrived. Send the same again within two minutes: it does not arrive twice"
      : "nobody knows whether it arrived. Look in the thread; what is missing needs another id",
    { state: "unsure" },
  );

/** What is wrong with it for this kind of place, and its files. All of that before it counts as sent. */
function prepare({ thread, files, replyTo }: MessageSpec, channel: any): File[] {
  if (isForum(channel) && !thread) throw new Refusal(400, 'a forum has posts only: give the message a "thread" with the name of the post');
  if (isForum(channel) && replyTo) throw new Refusal(400, "a forum has no messages to reply to");
  if (thread && (channel.isThread() || channel.isDMBased())) throw new Refusal(400, "a thread can only be opened in a channel");
  if (!isForum(channel) && !channel.isTextBased()) throw new Refusal(400, "nobody can write there");
  const limit = uploadLimitBytes(channel);
  return files.map((file) => {
    try {
      accessSync(file, constants.R_OK);
      const stats = statSync(file);
      if (!stats.isFile()) throw new Error("it is no file");
      if (stats.size > limit) throw new Error(`it is over ${Math.round(limit / 1024 / 1024)} MB, the most Discord takes there`);
      return { attachment: readFileSync(file), name: basename(file) };
    } catch (err) {
      throw new Refusal(400, `cannot send ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
