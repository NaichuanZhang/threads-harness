// ---------------------------------------------------------------------------
// Threads that stay open, because an app said so (`keepOpen` in PUT /v0/places)
//
// Discord takes a thread out of everybody's list when nobody has written there for a week
// at most, and anybody who may write in it can close it. Whoever waits for an answer then
// no longer finds it. So one that is closed is opened again at once. One that is locked
// stays closed: that is how a person ends a thread.
// ---------------------------------------------------------------------------

import { Routes } from "discord.js";
import { createLogger } from "../logging/logger.js";
import { keptByApps } from "../shared/config.js";
import { isRefusal, reasonOf } from "./places.js";
import { LONGEST_OPEN_MIN } from "./post.js";
import { idOf } from "./request.js";

const log = createLogger("apps");

/** What was closed while the bot was off, or while Discord did not answer. */
const LOOK_EVERY_MS = 10 * 60_000;
/** One that is locked or gone, or that the bot may not open, is not tried again for so long. */
const LEAVE_MS = 6 * 60 * 60_000;

interface State {
  archived: boolean;
  locked: boolean;
  /** Minutes without a message until Discord closes it. */
  closesAfter: number;
}

type RawThread = { id: string; thread_metadata?: { archived?: boolean; locked?: boolean; auto_archive_duration?: number } };

export class OpenThreads {
  /** One after another: after a night without the bot it can be many. */
  private queue: Promise<void> = Promise.resolve();
  private readonly left = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly client: any) {}

  /** Once the bot is connected. */
  start(): void {
    this.client.on("raw", this.onPacket);
    this.timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
    this.timer.unref?.();
    void this.look();
  }

  stop(): void {
    this.client.off("raw", this.onPacket);
    clearInterval(this.timer);
  }

  /** `anew`: the app said so just now, so also those that were left alone. Resolves when all have been looked at. */
  look({ anew = false } = {}): Promise<void> {
    if (anew) this.left.clear();
    for (const id of this.wanted()) {
      const known = this.client.channels.cache.get(id);
      // Discord tells of every open thread when the bot connects. So one that is not known is closed, or gone.
      if (known && isWell(stateOf(known))) continue;
      if ((this.left.get(id) ?? 0) > Date.now()) continue;
      this.inOrder(id, async () => {
        const channel = await this.client.channels.fetch(id, { force: true });
        return channel?.isThread() ? stateOf(channel) : undefined;
      });
    }
    return this.queue;
  }

  private wanted(): Set<string> {
    return new Set(keptByApps().all.flatMap(({ keepOpen }) => keepOpen.map(idOf)));
  }

  private readonly onPacket = ({ t, d }: { t?: string; d?: RawThread }): void => {
    if (t !== "THREAD_UPDATE" || !d?.thread_metadata || !this.wanted().has(d.id)) return;
    const { archived = false, locked = false, auto_archive_duration: closesAfter = LONGEST_OPEN_MIN } = d.thread_metadata;
    const state = { archived, locked, closesAfter };
    if (!locked) this.left.delete(d.id); // somebody may have unlocked it
    if (archived && !locked) this.inOrder(d.id, async () => state);
  };

  private inOrder(id: string, find: () => Promise<State | undefined>): void {
    this.queue = this.queue.then(async () => {
      try {
        const state = await find();
        if (!state || (state.archived && state.locked)) this.left.set(id, Date.now() + LEAVE_MS);
        else if (!isWell(state)) await this.open(id, state);
      } catch (err) {
        // Without an answer the next look tries it again.
        if (!isRefusal(err)) return;
        this.left.set(id, Date.now() + LEAVE_MS);
        log.warn("A thread cannot be kept open", { channelId: id, reason: reasonOf(err) });
      }
    });
  }

  private async open(id: string, { archived, closesAfter }: State): Promise<void> {
    const change = (body: object) => this.client.rest.patch(Routes.channel(id), { body });
    const stays = closesAfter < LONGEST_OPEN_MIN ? { auto_archive_duration: LONGEST_OPEN_MIN } : {};
    try {
      await change({ ...(archived ? { archived: false } : {}), ...stays });
    } catch (err) {
      // In a thread of somebody else that takes a permission which opening it does not.
      if (!isRefusal(err) || !archived || closesAfter >= LONGEST_OPEN_MIN) throw err;
      await change({ archived: false });
    }
    if (archived) log.info("Opened a thread again that an app keeps open", { channelId: id });
  }
}

const stateOf = ({ archived, locked, autoArchiveDuration }: any): State => ({ archived: archived === true, locked: locked === true, closesAfter: autoArchiveDuration ?? LONGEST_OPEN_MIN });
const isWell = ({ archived, closesAfter }: State): boolean => !archived && closesAfter >= LONGEST_OPEN_MIN;
