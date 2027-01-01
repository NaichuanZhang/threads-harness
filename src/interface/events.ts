// ---------------------------------------------------------------------------
// What happens in the places of apps: messages, reactions, turns and questions
//
// Recorded as Discord sends it, before anybody asks who may use the bot. Nothing of this
// starts an agent. Only places that some app with the need "chat" has are recorded, so
// without such an app nothing is kept at all.
// ---------------------------------------------------------------------------

import { getConfig, setConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { coversPlace, type App, type Whereabouts } from "../shared/apps.js";
import { getAppConfig } from "../shared/config.js";
import { threadEvents, type HowItEnded, type HowItSettled, type StartedBy, type ThreadPlace, type TurnFigures } from "../shared/thread-events.js";
import { addEvent, eventsAfter } from "./event-store.js";
import { noteArrival, noteChannelDeleted, noteDeleted } from "./message-store.js";
import { isWritten, roleOf, viewOf, type RawMessage } from "./message-view.js";
import { isRefusal } from "./places.js";
import { appWith, placeOf } from "./request.js";
import { noteThreadDeleted } from "./thread-store.js";

const log = createLogger("apps");

type RawReaction = { user_id?: string; channel_id: string; guild_id?: string; message_id: string; emoji?: { id?: string | null; name?: string | null } };
type RawDelete = { id?: string; ids?: string[]; channel_id: string; guild_id?: string };
const idsOf = ({ id, ids }: RawDelete): string[] => ids ?? (id ? [id] : []);

/** How many messages it remembers the last edit of. */
const MOST_EDITS = 1000;

/** The row in `config` with the apps that events are recorded for. */
const KNOWN_APPS = "events_apps";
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
  /** When messages were last edited, by id. */
  private readonly edits = new Map<string, string>();
  private isStopped = false;

  constructor(private readonly client: any) {}

  /** Before the bot connects, or what comes first is missed. */
  start(): void {
    this.client.on("raw", this.onPacket);
    threadEvents.on("started", this.onStarted);
    threadEvents.on("used", this.onUsed);
    threadEvents.on("ended", this.onEnded);
    threadEvents.on("asking", this.onAsking);
    threadEvents.on("settled", this.onSettled);
  }

  stop(): void {
    this.isStopped = true;
    this.client.off("raw", this.onPacket);
    threadEvents.off("started", this.onStarted);
    threadEvents.off("used", this.onUsed);
    threadEvents.off("ended", this.onEnded);
    threadEvents.off("asking", this.onAsking);
    threadEvents.off("settled", this.onSettled);
    this.wakeAll();
  }

  /** Nothing is recorded for an app while it is not in the config. One that is there again hears that it missed something. */
  noteApps(): void {
    const before = JSON.parse(getConfig(KNOWN_APPS) ?? "[]") as string[];
    const names = Object.entries(getAppConfig().apps).flatMap(([name, app]) => (app.needs.includes("chat") ? [name] : []));
    if (names.length === before.length && names.every((name) => before.includes(name))) return;
    setConfig(KNOWN_APPS, JSON.stringify(names));
    for (const name of names) if (!before.includes(name)) this.addGap('it was not in the config, or did not have "chat"', name);
  }

  /** The next events of this app's places after `n`, and how far that looked. Waits for one when there is none. */
  async read(name: string, n: number, { limit, waitMs }: { limit: number; waitMs: number }): Promise<{ events: object[]; upTo: number }> {
    const end = Date.now() + waitMs;
    let from = n;
    for (;;) {
      // In each round: it can get another place while it waits.
      const app = appWith(name, "chat");
      if (!app) return { events: [], upTo: from };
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
    // Always, or an app that comes back into the config would not hear of it.
    if (t === "READY") return this.onReady();
    if (t === "MESSAGE_CREATE") this.noteOwn(d as RawMessage);
    if (t === "MESSAGE_DELETE" || t === "MESSAGE_DELETE_BULK") this.inOrder(async () => noteDeleted(idsOf(d as RawDelete)));
    if (t === "THREAD_DELETE" || t === "CHANNEL_DELETE") this.inOrder(async () => {
      noteChannelDeleted((d as { id: string }).id);
      noteThreadDeleted((d as { id: string }).id);
    });
    this.noteApps();
    if (chatApps().length === 0) return;
    switch (t) {
      case "MESSAGE_CREATE":
        return this.note(d, () => isWritten(d as RawMessage) && { type: "message.new", message: viewOf(d as RawMessage, this.botId) });
      case "MESSAGE_UPDATE":
        return this.note(d, () => this.isEdit(d as RawMessage) && { type: "message.edited", message: viewOf(d as RawMessage, this.botId) });
      case "MESSAGE_DELETE":
      case "MESSAGE_DELETE_BULK":
        for (const id of idsOf(d as RawDelete)) this.note(d, () => ({ type: "message.deleted", message: { id } }));
        return;
      case "MESSAGE_REACTION_ADD":
        return this.noteReaction("reaction.added", d as RawReaction);
      case "MESSAGE_REACTION_REMOVE":
      case "MESSAGE_REACTION_REMOVE_EMOJI":
      case "MESSAGE_REACTION_REMOVE_ALL":
        return this.noteReaction("reaction.removed", d as RawReaction);
    }
  };

  /** Without `by`: all of them, or all with this emoji. */
  private noteReaction(type: string, d: RawReaction): void {
    const { user_id: id, message_id, emoji } = d;
    if (id !== undefined && id === this.botId) return;
    this.note(d, () => ({ type, message: { id: message_id }, ...(emoji ? { emoji: emoji.name ?? emoji.id ?? "?" } : {}), ...(id ? { by: { id, role: roleOf(id, this.botId) } } : {}) }));
  }

  /**
   * Did somebody change the text? Discord also says so when it has made the preview of a
   * link or somebody pins the message, with the time of the last edit. And the bot edits its
   * own status lines every few seconds.
   */
  private isEdit(message: RawMessage): boolean {
    const { id, author, edited_timestamp: at } = message;
    if (!at || author?.id === this.botId || !isWritten(message) || this.edits.get(id) === at) return false;
    this.edits.delete(id);
    this.edits.set(id, at);
    if (this.edits.size > MOST_EDITS) this.edits.delete(this.edits.keys().next().value!);
    return true;
  }

  /** A message of an app has arrived, which its sender may never have been told. */
  private noteOwn(message: RawMessage): void {
    const { id, channel_id: channelId, author, nonce, content = "", guild_id } = message;
    if (author?.id !== this.botId) return;
    if (nonce != null) return noteArrival({ id, channelId, nonce: String(nonce), text: content });
    // The first message of a post in a forum has its id.
    if (id === channelId) this.inOrder(async () => noteArrival({ id, channelId, forumId: (await this.whereIs(channelId, guild_id)).parentId ?? undefined, text: content }));
  }

  /** Discord starts anew: at the start of the bot, or when a lost connection could not be taken up again. */
  private onReady(): void {
    const reason = this.wasReady ? "the connection to Discord was lost" : "the bot was not running";
    this.wasReady = true;
    this.inOrder(async () => this.addGap(reason));
  }

  private readonly onStarted = ({ by, ...place }: ThreadPlace & { by: StartedBy }): void => this.noteAt(place, { type: "turn.started", by });

  private readonly onUsed = ({ figures, ...place }: ThreadPlace & { figures: TurnFigures }): void => this.noteAt(place, { type: "used", ...figures });

  /** Without `by` nothing had begun: somebody was refused. */
  private readonly onEnded = ({ how, by, ...place }: ThreadPlace & { how: HowItEnded; by?: StartedBy }): void => {
    if (by) this.noteAt(place, { type: "turn.ended", how, by });
  };

  private readonly onAsking = ({ askedIn, question, options }: { askedIn: string; question: string; options: string[] }): void => {
    if (chatApps().length > 0) this.note({ channel_id: askedIn }, () => ({ type: "question.asked", question, options }));
  };

  private readonly onSettled = ({ askedIn, how }: { askedIn: string; how: HowItSettled }): void => {
    if (chatApps().length > 0) this.note({ channel_id: askedIn }, () => ({ type: "question.answered", how }));
  };

  private get botId(): string | undefined {
    return this.client.user?.id;
  }

  /** The session knows where it is, also when its thread is deleted meanwhile. */
  private noteAt({ channelId: id, parentId, guildId }: ThreadPlace, event: object): void {
    if (chatApps().length > 0) this.note({ channel_id: id }, () => event, { id, parentId, guildId });
  }

  private note({ channel_id: id, guild_id }: { channel_id: string; guild_id?: string }, event: () => object | false, known?: Whereabouts): void {
    const at = new Date().toISOString();
    this.inOrder(async () => {
      const where = known ?? (await this.whereIs(id, guild_id));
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
  private addGap(reason: string, app?: string): void {
    this.add({ id: EVERYWHERE }, { at: new Date().toISOString(), type: "gap", reason }, app);
  }

  private add(where: Whereabouts, event: object, app?: string): void {
    addEvent(where, event, app);
    this.wakeAll();
  }

  /**
   * Discord says the channel only. An old thread is not known here until somebody asks for
   * it: discord.js keeps one without its channel when a message comes from there.
   */
  private async whereIs(id: string, guildId: string | undefined): Promise<Whereabouts> {
    const cached = this.client.channels.cache.get(id);
    const isKnown = cached && !(cached.isThread?.() && !cached.parentId);
    const channel = isKnown
      ? cached
      : await this.client.channels.fetch(id, { force: true }).catch((err: unknown) => {
          if (isRefusal(err)) return null;
          throw err;
        });
    const isThread = channel?.isThread?.() === true;
    return { id, parentId: isThread ? channel.parentId : null, guildId: guildId ?? channel?.guildId ?? null };
  }
}
