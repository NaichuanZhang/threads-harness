// ---------------------------------------------------------------------------
// What an app can see of its places, and what it can say there. For the need "chat".
//
//   GET  /v0/events?after=<cursor>&wait=30     what happened since
//   GET  /v0/places/<place>                    what it is, and its agent
//   GET  /v0/places/<place>/messages?after=    what was said, oldest first
//   GET  /v0/places/<place>/messages/<id>      one message
//   POST /v0/places/<place>/typing             show for some seconds that something is coming
//   PUT, DELETE /v0/places/<place>/messages/<id>/reactions/<emoji>
//   PUT  /v0/messages/<id>                     post a message, or change it
//   GET  /v0/messages/<id>                     what became of it
//   POST /v0/presses/<id>                      answer a click on one of its buttons
//   PUT  /v0/threads/<id>                      open a thread
//   GET  /v0/threads/<id>                      which one it is
// ---------------------------------------------------------------------------

import { Routes } from "discord.js";
import { z } from "zod";
import { isWaitingForAnswer } from "../agent/questions.js";
import { chosenIn } from "../bot/model-switch.js";
import { contextOf } from "../sdk/context.js";
import { activeSdkSessions, isSdkSessionBusy } from "../sdk/index.js";
import { answersIn } from "../shared/access.js";
import { compareIds } from "../shared/discord-utils.js";
import { cursorAt, lastEvent, readCursor } from "./event-store.js";
import type { EventLog } from "./events.js";
import { messageSchema } from "./message-spec.js";
import { getMessage, type AppMessage } from "./message-store.js";
import { isShown, isWritten, viewOf, type RawMessage } from "./message-view.js";
import type { Outbox } from "./outbox.js";
import { fetchPlace, isRefusal, reasonOf } from "./places.js";
import type { Presses } from "./presses.js";
import { appWith, checked, idOf, placeInPath, placeOf, Refusal, requireApp, type AppReply, type AppRequest } from "./request.js";
import { typeOf } from "./server-routes.js";
import { threadSchema, type ThreadMaker } from "./thread-maker.js";
import { getThread, type AppThread } from "./thread-store.js";

const LONGEST_WAIT_S = 30;
const MOST = 100;

const count = (least: number, most: number, usual: number) => z.coerce.number().int().min(least).max(most).default(usual);
const messageId = z.string().regex(/^\d{15,22}$/, "must be the id of a message");
/** One of Unicode's, or `name:id` for one of a server's own. It goes into an address, so no dots. */
const emojiSchema = z.string().max(60).regex(/^[^\s.]+$/, "must be an emoji, or the name:id of one of the server's own");
const eventQuery = z.strictObject({ after: z.string().optional(), wait: count(0, LONGEST_WAIT_S, 0), limit: count(1, MOST, MOST) });
const messageQuery = z.strictObject({ after: messageId.optional(), limit: count(1, MOST, 50), notices: z.literal("1").optional() });
/** A message of the bot that is there already, and is this app's from now on. */
const adopting = z.looseObject({ adopt: messageId.optional() });

const queryOf = ({ query }: AppRequest): Record<string, string> => Object.fromEntries(query ?? []);

const ownId = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/, "must be letters, digits and . _ : -, at most 100");
const answerSchema = z.strictObject({ text: z.string().trim().min(1).max(2000).optional(), everyone: z.boolean().default(false), close: z.boolean().default(false) });

/** The id of our own for a message, Discord's, and what became of it. */
const posted = ({ id, spec, state, messageId, threadId, used, error }: AppMessage): object => ({
  id, place: spec.place, state: state === "sending" ? "unsure" : state, message: messageId,
  ...(threadId ? { thread: placeOf(threadId) } : {}), ...(used ? { used } : {}), ...(error ? { error } : {}),
});

/** The id of our own for a thread, Discord's, and what became of it. */
const opened = ({ id, channelId, name, state, threadId }: AppThread): object => ({
  id, place: placeOf(channelId), name, state: state === "making" ? "unsure" : state, thread: threadId ? placeOf(threadId) : null,
});

export class ChatRoutes {
  constructor(
    private readonly client: any, private readonly events: EventLog, private readonly outbox: Outbox, private readonly presses: Presses, private readonly threads: ThreadMaker,
  ) {}

  /** Undefined: not a request for this. */
  async handle(request: AppRequest, app: string): Promise<AppReply | undefined> {
    const { method, path } = request;
    const [resource, place, what, ...more] = path;
    if (resource === "places" && what === "messages" && more.length === 3 && more[1] === "reactions") {
      return this.react(request.method, app, placeInPath(place), checked(messageId, more[0]), checked(emojiSchema, more[2]));
    }
    if (method === "GET" && resource === "places" && what === "messages" && more.length === 1) return this.readMessage(app, placeInPath(place), checked(messageId, more[0]));
    if (more.length > 0) return undefined;
    if (resource === "threads" && place !== undefined && what === undefined) return this.thread(request, app, checked(ownId, place));
    if (method === "POST" && resource === "places" && what === "typing") return this.showTyping(app, placeInPath(place));
    if (resource === "messages" && place !== undefined && what === undefined) return this.message(request, app, checked(ownId, place));
    if (method === "POST" && resource === "presses" && place !== undefined && what === undefined) {
      requireApp(app, "chat");
      await this.presses.answer(app, place, checked(answerSchema, await request.body()));
      return { status: 200, body: {} };
    }
    if (method !== "GET") return undefined;
    if (resource === "events" && place === undefined) return this.readEvents(app, checked(eventQuery, queryOf(request)));
    if (resource !== "places" || place === undefined) return undefined;
    if (what === undefined) return this.describe(app, placeInPath(place));
    if (what === "messages") return this.readMessages(app, placeInPath(place), checked(messageQuery, queryOf(request)));
    return undefined;
  }

  private async readEvents(name: string, { after, wait, limit }: z.infer<typeof eventQuery>): Promise<AppReply> {
    requireApp(name, "chat");
    this.events.noteApps();
    // Without a cursor: from now on.
    if (after === undefined) return { status: 200, body: { events: [], cursor: cursorAt(lastEvent()) } };
    const n = readCursor(after);
    if (n === undefined) {
      throw new Refusal(410, "what came after this cursor is not all there any more: read the messages of your places again, then go on with this cursor", { cursor: cursorAt(lastEvent()) });
    }
    const { events, upTo } = await this.events.read(name, n, { limit, waitMs: wait * 1000 });
    return { status: 200, body: { events, cursor: cursorAt(upTo) } };
  }

  private async message({ method, body }: AppRequest, app: string, id: string): Promise<AppReply | undefined> {
    requireApp(app, "chat");
    if (method === "GET") {
      const found = getMessage(app, id);
      if (!found) throw new Refusal(404, "no message with this id was posted");
      return { status: 200, body: posted(found) };
    }
    if (method !== "PUT") return undefined;
    const { adopt, ...sent } = checked(adopting, await body());
    const spec = checked(messageSchema, sent);
    const channel = await this.channel(app, idOf(spec.place));
    if (adopt === undefined) return { status: 200, body: posted(await this.outbox.put(app, id, spec, channel)) };
    if (spec.files.length > 0 || spec.replyTo || spec.thread) throw new Refusal(400, 'a message that is there cannot get "files", "replyTo" or "thread"');
    const { author } = await this.fetchMessage(channel.id, adopt);
    if (author?.id !== this.client.user?.id) throw new Refusal(403, "only a message of the bot can be changed");
    return { status: 200, body: posted(await this.outbox.adopt(app, id, spec, channel, adopt)) };
  }

  private async thread({ method, body }: AppRequest, app: string, id: string): Promise<AppReply | undefined> {
    requireApp(app, "chat");
    if (method === "GET") {
      const found = getThread(app, id);
      if (!found) throw new Refusal(404, "no thread with this id was opened");
      return { status: 200, body: opened(found) };
    }
    if (method !== "PUT") return undefined;
    const spec = checked(threadSchema, await body());
    if (spec.notes && !appWith(app, "wake")) throw new Refusal(403, `"notes" tell an agent what to do, and for that the app "${app}" needs "wake"`);
    const { thread, ...more } = await this.threads.put(app, id, spec, await this.channel(app, idOf(spec.place)));
    return { status: 200, body: { ...opened(thread), ...more } };
  }

  private async channel(name: string, id: string): Promise<any> {
    return fetchPlace(this.client, name, requireApp(name, "chat"), id);
  }

  /** The bot's own reaction. Adding one that is there, and removing one that is not, changes nothing. */
  private async react(method: string, name: string, id: string, message: string, emoji: string): Promise<AppReply | undefined> {
    if (method !== "PUT" && method !== "DELETE") return undefined;
    await this.channel(name, id);
    const route = Routes.channelMessageOwnReaction(id, message, encodeURIComponent(emoji));
    try {
      await (method === "PUT" ? this.client.rest.put(route) : this.client.rest.delete(route));
    } catch (err) {
      throw isRefusal(err) ? new Refusal(502, reasonOf(err)) : new Refusal(503, "Discord does not answer");
    }
    return { status: 200, body: {} };
  }

  private async showTyping(name: string, id: string): Promise<AppReply> {
    const channel = await this.channel(name, id);
    if (!channel.isTextBased()) throw new Refusal(400, "nobody can write there");
    await channel.sendTyping().catch((err: unknown) => {
      throw isRefusal(err) ? new Refusal(502, reasonOf(err)) : new Refusal(503, "Discord does not answer");
    });
    return { status: 200, body: {} };
  }

  private async describe(name: string, id: string): Promise<AppReply> {
    const channel = await fetchPlace(this.client, name, appWith(name, "places") ?? requireApp(name, "chat"), id);
    const isThread = channel.isThread();
    const parentId: string | null = isThread ? channel.parentId : null;
    return {
      status: 200,
      body: {
        place: placeOf(id),
        kind: channel.isDMBased() ? "dm" : isThread ? "thread" : "channel",
        ...(isThread || channel.isDMBased() ? {} : { type: typeOf(channel.type) }),
        name: channel.name ?? null,
        ...(channel.guild ? { server: { place: placeOf(channel.guild.id), name: channel.guild.name } } : {}),
        ...(isThread ? { parent: placeOf(parentId ?? ""), owner: channel.ownerId ?? null, archived: channel.archived === true, locked: channel.locked === true } : {}),
        lastMessage: channel.lastMessageId ?? null,
        agent: agentIn(id),
        // What counts there, whoever set it.
        context: contextOf({ channelId: id, parentId, guildId: channel.guildId })?.name ?? null,
        answers: answersIn({ id, parentId, guildId: channel.guildId })?.rule ?? null,
        chosen: chosenIn(id),
      },
    };
  }

  private async readMessages(name: string, id: string, { after, limit, notices }: z.infer<typeof messageQuery>): Promise<AppReply> {
    await this.channel(name, id);
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const found = (await this.client.rest.get(Routes.channelMessages(id), { query }).catch((err: unknown) => {
      throw isRefusal(err) ? new Refusal(403, "the bot may not read the messages there") : new Refusal(503, "Discord does not answer");
    })) as RawMessage[];
    const messages = [...found].sort((a, b) => compareIds(a.id, b.id));
    return {
      status: 200,
      body: {
        messages: messages.filter(notices ? isShown : isWritten).map((message) => viewOf(message, this.client.user?.id)),
        // Discord's own notices are left out, so the last one read can be newer than the last one here.
        last: messages.at(-1)?.id ?? after ?? null,
        ...(after ? { more: found.length === limit } : {}),
      },
    };
  }

  private async readMessage(name: string, id: string, message: string): Promise<AppReply> {
    await this.channel(name, id);
    const found = await this.fetchMessage(id, message);
    if (!isShown(found)) throw new Refusal(404, "there is no such message");
    return { status: 200, body: viewOf(found, this.client.user?.id) };
  }

  private async fetchMessage(id: string, message: string): Promise<RawMessage> {
    try {
      return (await this.client.rest.get(Routes.channelMessage(id, message))) as RawMessage;
    } catch (err) {
      if (!isRefusal(err)) throw new Refusal(503, "Discord does not answer");
      throw (err as { status?: number }).status === 403 ? new Refusal(403, "the bot may not read the messages there") : new Refusal(404, "there is no such message");
    }
  }
}

/** What an agent in this place is doing. `none`: no session is open. The next message opens one, with what was said before. */
function agentIn(id: string): object {
  const session = activeSdkSessions().find(({ channelId }) => channelId === id);
  if (!session) return { state: "none" };
  const state = isWaitingForAnswer(id) ? "waiting" : isSdkSessionBusy(id) ? "working" : "idle";
  return { state, model: session.model };
}
