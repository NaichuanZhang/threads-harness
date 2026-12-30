// ---------------------------------------------------------------------------
// What happens in the places of apps: messages, reactions, turns and questions
//
// Recorded as Discord sends it, before anybody asks who may use the bot. Nothing of this
// starts an agent. Only places that some app with the need "chat" has are recorded, so
// without such an app nothing is kept at all.
// ---------------------------------------------------------------------------

import { createLogger } from "../logging/logger.js";
import { coversPlace, type App, type Whereabouts } from "../shared/apps.js";
import { getAppConfig } from "../shared/config.js";
import { threadEvents, type HowItEnded, type StartedBy, type TurnFigures } from "../shared/thread-events.js";
import { addEvent, eventsAfter } from "./event-store.js";
import { isWritten, roleOf, viewOf, type RawMessage } from "./message-view.js";
import { isRefusal } from "./places.js";
import { placeOf } from "./request.js";

const log = createLogger("apps");

type RawReaction = { user_id: string; channel_id: string; guild_id?: string; message_id: string; emoji: { id?: string | null; name?: string | null } };
type RawDelete = { id?: string; ids?: string[]; channel_id: string; guild_id?: string };

/** The place of a gap. */
const EVERYWHERE = "";
/** Rows looked at in one go. An app may have few of them. */
const BATCH = 500;

const placed = ({ id, parentId }: Whereabouts): object => ({ place: placeOf(id), ...(parentId ? { parent: placeOf(parentId) } : {}) });

const chatApps = (): App[] => Object.values(getAppConfig().apps).filter((app) => app.needs.includes("chat"));

export class EventLog {
  /** One after another, in the order Discord sent them: the parent of an old thread has to be asked for. */
  private queue: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<() => void>();
  private wasReady = false;
  private isStopped = false;

  constructor(private readonly client: any) {}

  /** Before the bot connects, or what comes first is missed. */
  start(): void {
    this.client.on("raw", this.onPacket);
    threadEvents.on("started", this.onStarted);
    threadEvents.on("used", this.onUsed);
    threadEvents.on("ended", this.onEnded);
    threadEvents.on("asking", this.onAsking);
  }

  stop(): void {
    this.isStopped = true;
    this.client.off("raw", this.onPacket);
    threadEvents.off("started", this.onStarted);
    threadEvents.off("used", this.onUsed);
    threadEvents.off("ended", this.onEnded);
    threadEvents.off("asking", this.onAsking);
    this.wakeAll();
  }

  /** The next events of this app's places after `n`, and how far that looked. Waits for one when there is none. */
  async read(name: string, app: App, n: number, { limit, waitMs }: { limit: number; waitMs: number }): Promise<{ events: object[]; upTo: number }> {
    const end = Date.now() + waitMs;
    let from = n;
    for (;;) {
      const found = this.look(name, app, from, limit);
      from = found.upTo;
      const left = end - Date.now();
      if (found.events.length > 0 || left <= 0 || this.isStopped) return found;
      await this.next(left);
    }
  }

  private look(name: string, app: App, n: number, limit: number): { events: object[]; upTo: number } {
    const events: object[] = [];
    let upTo = n;
    for (;;) {
      const rows = eventsAfter(upTo, BATCH);
      for (const row of rows) {
        upTo = row.n;
        if (row.where.id !== EVERYWHERE && !coversPlace(app, row.where)) continue;
        if (row.app !== null && row.app !== name) continue;
        events.push(JSON.parse(row.json) as object);
        if (events.length === limit) return { events, upTo };
      }
      if (rows.length < BATCH) return { events, upTo };
    }
  }

  private next(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.waiting.add(done);
    });
  }

  private wakeAll(): void {
    for (const wake of [...this.waiting]) wake();
  }

  // --- Recording -------------------------------------------------------------

  private readonly onPacket = ({ t, d }: { t?: string; d?: any }): void => {
    if (chatApps().length === 0) return;
    switch (t) {
      case "READY":
        return this.onReady();
      case "MESSAGE_CREATE":
        return this.note(d, () => isWritten(d as RawMessage) && { type: "message.new", message: viewOf(d as RawMessage, this.botId) });
      case "MESSAGE_UPDATE":
        // Discord sends one as well when it has made the preview of a link.
        // And the bot edits its own status lines every few seconds.
        return this.note(d, () => d.edited_timestamp && d.author?.id !== this.botId && isWritten(d as RawMessage) && { type: "message.edited", message: viewOf(d as RawMessage, this.botId) });
      case "MESSAGE_DELETE":
      case "MESSAGE_DELETE_BULK":
        for (const id of (d as RawDelete).ids ?? [(d as RawDelete).id]) this.note(d, () => ({ type: "message.deleted", message: { id } }));
        return;
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_REACTION_REMOVE":
        return this.note(d, () => {
          const { user_id: id, message_id, emoji } = d as RawReaction;
          return id !== this.botId && { type: t.endsWith("ADD") ? "reaction.added" : "reaction.removed", message: { id: message_id }, emoji: emoji.name ?? emoji.id ?? "?", by: { id, role: roleOf(id, this.botId) } };
        });
    }
  };

  /** Discord starts anew: at the start of the bot, or when a lost connection could not be taken up again. */
  private onReady(): void {
    const reason = this.wasReady ? "the connection to Discord was lost" : "the bot was not running";
    this.wasReady = true;
    this.inOrder(async () => this.addGap(reason));
  }

  private readonly onStarted = ({ channelId, by }: { channelId: string; by: StartedBy }): void =>
    this.note({ channel_id: channelId }, () => ({ type: "turn.started", by }));

  private readonly onUsed = ({ channelId, figures }: { channelId: string; figures: TurnFigures }): void =>
    this.note({ channel_id: channelId }, () => ({ type: "used", ...figures }));

  private readonly onEnded = ({ channelId, how, by }: { channelId: string; how: HowItEnded; by?: StartedBy }): void =>
    this.note({ channel_id: channelId }, () => ({ type: "turn.ended", how, ...(by ? { by } : {}) }));

  private readonly onAsking = ({ channelId, question, options }: { channelId: string; question: string; options: string[] }): void =>
    this.note({ channel_id: channelId }, () => ({ type: "question.asked", question, options }));

  private get botId(): string | undefined {
    return this.client.user?.id;
  }

  private note({ channel_id: id, guild_id }: { channel_id: string; guild_id?: string }, event: () => object | false | null | undefined): void {
    const at = new Date().toISOString();
    this.inOrder(async () => {
      const where = await this.whereIs(id, guild_id);
      if (!chatApps().some((app) => coversPlace(app, where))) return;
      const what = event();
      if (what) this.add(where, { at, ...placed(where), ...what });
    });
  }

  /** Something that concerns this app only. It is on record when this returns. */
  tell(app: string, where: Whereabouts, event: object): void {
    this.add(where, { at: new Date().toISOString(), ...placed(where), ...event }, app);
  }

  private inOrder(record: () => Promise<void>): void {
    this.queue = this.queue.then(record).catch((err) => {
      log.error("Could not record what happened in the places of apps", err);
      try {
        this.addGap("something could not be recorded");
      } catch {
        // The database is the problem, and that is in the log.
      }
    });
  }

  /** Something may be missing, nobody knows where. */
  private addGap(reason: string): void {
    this.add({ id: EVERYWHERE }, { at: new Date().toISOString(), type: "gap", reason });
  }

  private add(where: Whereabouts, event: object, app?: string): void {
    addEvent(where, event, app);
    this.wakeAll();
  }

  /** Discord says the channel only. An old thread is not known here until somebody asks for it. */
  private async whereIs(id: string, guildId: string | undefined): Promise<Whereabouts> {
    const cached = this.client.channels.cache.get(id);
    const channel = cached ?? (await this.client.channels.fetch(id).catch((err: unknown) => {
      if (isRefusal(err)) return null;
      throw err;
    }));
    const isThread = channel?.isThread?.() === true;
    return { id, parentId: isThread ? channel.parentId : null, guildId: guildId ?? channel?.guildId ?? null };
  }
}
