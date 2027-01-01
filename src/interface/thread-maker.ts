// ---------------------------------------------------------------------------
// Threads that apps open without a message above them
//
// As with messages (outbox.ts) the app names each with an id of its own, so it can ask again
// whenever it is not sure. Discord takes no nonce for a thread. But it has a list of all open
// ones, so after a lost answer the bot looks there first.
// ---------------------------------------------------------------------------

import { Routes, SnowflakeUtil } from "discord.js";
import { z } from "zod";
import { registerBotThread } from "../bot/messages.js";
import { createLogger } from "../logging/logger.js";
import { seedNotes } from "../sdk/session-dirs.js";
import { profileAt } from "../shared/config.js";
import { isForum } from "../shared/discord-utils.js";
import { InTurn } from "./in-turn.js";
import { isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { placeOf, placeSchema, Refusal } from "./request.js";
import { getThread, isOnRecord, saveThread, type AppThread } from "./thread-store.js";

const log = createLogger("apps");

/** One that was asked for can take this long to be in Discord's list. */
const SETTLES_MS = 10_000;
/** How far the clocks of Discord and this machine may be apart. */
const CLOCKS_MS = 60_000;
const UNKNOWN_CHANNEL = 10003;
const THREAD_IS_ARCHIVED = 50083;
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export const threadSchema = z.strictObject({
  /** The channel. */
  place: placeSchema,
  name: z.string().trim().min(1).max(100),
  /** What its agents read first, each time. */
  notes: z.string().trim().min(1).max(20_000).optional(),
  /** Who is added to it, and so sees it in their list. */
  people: z.array(z.string().regex(/^\d{15,22}$/, "must be the id of a user")).max(20).default([]),
});
type ThreadSpec = z.infer<typeof threadSchema>;

/** `notes`: false when its agent has notes of its own already, which stay. */
type Put = { thread: AppThread; notes?: boolean };

export class ThreadMaker {
  private readonly inTurn = new InTurn();

  constructor(private readonly client: any, private readonly discord: Poster) {}

  /** `channel`: the place, as Discord has it now. */
  put(app: string, id: string, spec: ThreadSpec, channel: any): Promise<Put> {
    return this.inTurn.run(app, id, async () => {
      if (isForum(channel)) throw new Refusal(400, 'a forum has posts only: send a message with a "thread"');
      if (!channel.threads) throw new Refusal(400, "a thread can only be opened in a channel");
      if (spec.notes && profileAt(channel.id, null)) throw new Refusal(400, "an agent with a profile reads no notes");
      const before = getThread(app, id);
      if (before?.state === "deleted") throw deleted();
      if (before && before.state !== "failed" && before.channelId !== channel.id) throw new Refusal(409, "there is a thread with this id already, in another place");
      const wanted: AppThread = { app, id, channelId: channel.id, name: spec.name, state: "making", threadId: null, at: Date.now() };
      // Of one channel one after another: while one is looked for by its name, no other is on its way.
      const thread = before?.state === "there" ? await this.stillThere(before) : await this.inTurn.run("", channel.id, () => this.make(before, wanted, channel));
      registerBotThread(thread.threadId!);
      const notes = spec.notes ? seedNotes(thread.threadId!, channel.id, thread.name, spec.notes) : undefined;
      await this.addAll(thread, spec.people);
      return { thread, ...(notes === undefined ? {} : { notes }) };
    });
  }

  /** It can have been deleted while the bot was off. */
  private async stillThere(thread: AppThread): Promise<AppThread> {
    try {
      if (await this.client.channels.fetch(thread.threadId!, { force: true })) return thread;
    } catch (err) {
      if (!isRefusal(err)) throw new Refusal(503, "Discord does not answer", { state: "there", thread: placeOf(thread.threadId!) });
      if (codeOf(err) !== UNKNOWN_CHANNEL) return thread; // hidden from the bot is not deleted
    }
    saveThread({ ...thread, state: "deleted" });
    throw deleted();
  }

  private async make(before: AppThread | undefined, thread: AppThread, channel: any): Promise<AppThread> {
    if (before?.state === "making") {
      const threadId = await this.findMade(before, channel);
      if (threadId) return saveThread({ ...before, state: "there", threadId });
      const left = before.at + SETTLES_MS - Date.now();
      if (left > 0) throw unsure(`Send it again in ${Math.ceil(left / 1000)} seconds`);
    }
    saveThread(thread);
    try {
      const { id: threadId } = await this.discord.makeThread(channel, thread.name);
      return saveThread({ ...thread, state: "there", threadId });
    } catch (err) {
      if (isRefusal(err)) {
        saveThread({ ...thread, state: "failed" });
        throw new Refusal(502, reasonOf(err), { state: "failed" });
      }
      // From now on it can take a while to be in the list: the request itself may have taken longer than that.
      saveThread({ ...thread, at: Date.now() });
      log.warn("Discord did not say whether a thread was opened", { app: thread.app, id: thread.id, error: String(err) });
      throw unsure("Send it again: the bot looks for it first");
    }
  }

  /** The one whose receipt got lost. */
  private async findMade({ name, channelId, at }: AppThread, channel: any): Promise<string | undefined> {
    const { threads } = (await this.client.rest.get(Routes.guildActiveThreads(channel.guildId)).catch(() => {
      throw new Refusal(503, "Discord does not answer");
    })) as { threads: { id: string; name: string; parent_id?: string; owner_id?: string }[] };
    const ours = threads.filter(
      (one) => one.parent_id === channelId && one.name === name && one.owner_id === this.client.user?.id && SnowflakeUtil.timestampFrom(one.id) > at - CLOCKS_MS && !isOnRecord(one.id),
    );
    for (const { id } of ours) if (!(await this.hasMessage(channelId, id))) return id;
    return undefined;
  }

  /** A thread on a message has its id, so it is another one. */
  private async hasMessage(channelId: string, id: string): Promise<boolean> {
    try {
      await this.client.rest.get(Routes.channelMessage(channelId, id));
      return true;
    } catch (err) {
      if (isRefusal(err)) return false;
      throw new Refusal(503, "Discord does not answer");
    }
  }

  /** Everybody who can be added, also when somebody cannot. */
  private async addAll({ app, id, threadId }: AppThread, people: readonly string[]): Promise<void> {
    const more = { state: "there", thread: placeOf(threadId!) };
    const refused: string[] = [];
    for (const person of people) {
      try {
        await this.client.rest.put(Routes.threadMembers(threadId!, person));
      } catch (err) {
        if (codeOf(err) === UNKNOWN_CHANNEL) {
          saveThread({ ...getThread(app, id)!, state: "deleted" });
          throw deleted();
        }
        if (codeOf(err) === THREAD_IS_ARCHIVED) return; // it is in nobody's list, and stays closed
        if (!isRefusal(err)) throw new Refusal(503, "the thread is there, but Discord did not say whether everybody was added. Send it again", more);
        refused.push(`${person} (${reasonOf(err)})`);
      }
    }
    if (refused.length > 0) throw new Refusal(502, `the thread is there, but these could not be added: ${refused.join(", ")}`, more);
  }
}

const deleted = (): Refusal => new Refusal(410, "somebody deleted this thread; a new one needs another id", { state: "deleted" });
const unsure = (next: string): Refusal => new Refusal(503, `Discord did not say whether the thread is there. ${next}`, { state: "unsure" });
