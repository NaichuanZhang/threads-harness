// ---------------------------------------------------------------------------
// Threads that stay open, because an app said so (`keepOpen` in PUT /v0/places)
//
// Discord hides a thread from everybody's list when nothing has happened in it for a week
// at most, archives it some time later, and anybody who may write there can close it. Whoever
// waits for an answer then no longer finds it. So one that is closed is opened again at once,
// and one that is quiet gets a sign of life before it is hidden. A locked one stays closed:
// that is how a person ends a thread.
//
// Every step asks Discord for the thread first. What was true when it got into the queue need
// not be true any more: somebody can have locked it, or the app taken it off its list.
// ---------------------------------------------------------------------------

import { Routes, SnowflakeUtil } from "discord.js";
import { createLogger } from "../logging/logger.js";
import { keptByApps } from "../shared/config.js";
import { isRefusal, reasonOf } from "./places.js";
import { LONGEST_OPEN_MIN } from "./post.js";
import { appWith, idOf } from "./request.js";

const log = createLogger("apps");

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** What was closed while the bot was off, or while Discord did not answer, and what is about to be hidden. */
const LOOK_EVERY_MS = 10 * MINUTE;
/** One that is locked or gone is not looked at for so long. */
const LEAVE_MS = 6 * HOUR;
/** And one where Discord said no. Somebody may be putting that right. */
const REFUSED_MS = 30 * MINUTE;
/** So long before it would be hidden. */
const AHEAD_MS = 24 * HOUR;
/** Setting another time and the longest one again counts as activity, and nobody sees it. */
const ANOTHER_MIN = 3 * 24 * 60;

/** Why one is left alone for now. */
interface Left {
  until: number;
  reason: string;
}

type RawThread = { id: string; thread_metadata?: { archived?: boolean; locked?: boolean } };
type RawServer = { id: string; threads?: { id: string }[] };

export class OpenThreads {
  /** One after another: after a night without the bot it can be many. */
  private queue: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<string>();
  private readonly left = new Map<string, Left>();
  /** What discord.js knows of these can be old: they were missing when Discord listed the open ones again. */
  private readonly unsure = new Set<string>();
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

  /** `added`: what an app has on its list since just now, so also those that were left alone. Resolves when all have been looked at. */
  look(added: readonly string[] = []): Promise<void> {
    for (const place of added) this.left.delete(idOf(place));
    for (const id of this.wanted()) {
      const known = this.client.channels.cache.get(id);
      // Discord tells of every open thread when the bot connects. So one that is not known is closed, or gone.
      if (known && !this.unsure.has(id) && !needs(known)) continue;
      if ((this.left.get(id)?.until ?? 0) <= Date.now()) this.inOrder(id);
    }
    return this.queue;
  }

  /** Those that the bot cannot keep open, for the app. */
  problemsOf(places: readonly string[]): { place: string; reason: string }[] {
    return places.flatMap((place) => {
      const left = this.left.get(idOf(place));
      return left ? [{ place, reason: left.reason }] : [];
    });
  }

  private wanted(): Set<string> {
    return new Set(keptByApps().all.filter(({ app }) => appWith(app, "places")).flatMap(({ keepOpen }) => keepOpen.map(idOf)));
  }

  private readonly onPacket = ({ t, d }: { t?: string; d?: unknown }): void => {
    if (t === "THREAD_UPDATE") {
      const { id, thread_metadata: now } = d as RawThread;
      if (!now || !this.wanted().has(id)) return;
      if (!now.locked) this.left.delete(id); // somebody may have unlocked it
      if (now.archived && !now.locked) this.inOrder(id);
    }
    // All its open threads, also after a connection that could not be taken up again. discord.js keeps the others as they were.
    if (t === "GUILD_CREATE") {
      const { id: serverId, threads = [] } = d as RawServer;
      const open = new Set(threads.map(({ id }) => id));
      for (const id of this.wanted()) {
        if (open.has(id) || this.client.channels.cache.get(id)?.guildId !== serverId) continue;
        this.unsure.add(id);
        this.inOrder(id);
      }
    }
  };

  private inOrder(id: string): void {
    if (this.waiting.has(id)) return;
    this.waiting.add(id);
    this.queue = this.queue.then(async () => {
      this.waiting.delete(id);
      if (!this.wanted().has(id)) return;
      try {
        await this.keepOpen(id);
      } catch (err) {
        // Without an answer the next look tries it again.
        if (isRefusal(err)) this.leave(id, (err as { status?: number }).status === 404 ? LEAVE_MS : REFUSED_MS, reasonOf(err));
      }
    });
  }

  private async keepOpen(id: string): Promise<void> {
    const thread = await this.client.channels.fetch(id, { force: true });
    this.unsure.delete(id);
    if (!thread?.isThread()) return this.leave(id, LEAVE_MS, "it is no thread, or it is gone");
    const need = needs(thread);
    if (thread.locked && need === "opening") return this.leave(id, LEAVE_MS, "somebody locked it");
    if (!need) return void this.left.delete(id);

    const change = (body: object) => this.client.rest.patch(Routes.channel(id), { body });
    const longest = { auto_archive_duration: LONGEST_OPEN_MIN };
    if (need === "opening") {
      await change({ archived: false });
      log.info("Opened a thread again that an app keeps open", { channelId: id });
      if (!isShort(thread)) return void this.left.delete(id);
    }
    try {
      if (need === "activity") await change({ auto_archive_duration: ANOTHER_MIN });
      await change(longest);
      this.left.delete(id);
    } catch (err) {
      if (!isRefusal(err)) throw err;
      // In a thread of somebody else that takes a permission which opening it does not.
      this.leave(id, LEAVE_MS, `it is open, but Discord hides it after ${thread.autoArchiveDuration / 60 / 24} days without a message: the bot needs Manage Threads there to prevent that`);
    }
  }

  /** Said once in the log, until it is another reason. */
  private leave(id: string, ms: number, reason: string): void {
    if (this.left.get(id)?.reason !== reason) log.warn("A thread cannot be kept open", { channelId: id, reason });
    this.left.set(id, { until: Date.now() + ms, reason });
  }
}

const isShort = ({ autoArchiveDuration }: any): boolean => (autoArchiveDuration ?? LONGEST_OPEN_MIN) < LONGEST_OPEN_MIN;

/** What has to be done for a thread, if anything. */
function needs(thread: any): "opening" | "time" | "activity" | undefined {
  if (thread.archived) return "opening";
  if (isShort(thread)) return "time";
  const { lastMessageId, archiveTimestamp } = thread;
  // The second changes when it is opened or gets another time, which Discord counts as well.
  const activeAt = Math.max(lastMessageId ? SnowflakeUtil.timestampFrom(lastMessageId) : 0, archiveTimestamp ?? 0);
  return activeAt > 0 && Date.now() - activeAt > LONGEST_OPEN_MIN * MINUTE - AHEAD_MS ? "activity" : undefined;
}
