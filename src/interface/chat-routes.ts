// ---------------------------------------------------------------------------
// What an app can see of its places, and what it can say there. For the need "chat".
//
//   GET  /v0/events?after=<cursor>&wait=30     what happened since
//   GET  /v0/places/<place>                    what it is, and its agent
//   GET  /v0/places/<place>/messages?after=    what was said, oldest first
//   PUT  /v0/messages/<id>                     post a message, or change it
//   GET  /v0/messages/<id>                     what became of it
//   POST /v0/presses/<id>                      answer a click on one of its buttons
// ---------------------------------------------------------------------------

import { Routes } from "discord.js";
import { z } from "zod";
import { isWaitingForAnswer } from "../agent/questions.js";
import { activeSdkSessions, isSdkSessionBusy } from "../sdk/index.js";
import { coversPlace } from "../shared/apps.js";
import { compareIds } from "../shared/discord-utils.js";
import { cursorAt, lastEvent, readCursor } from "./event-store.js";
import type { EventLog } from "./events.js";
import { messageSchema } from "./message-spec.js";
import { getMessage, type AppMessage } from "./message-store.js";
import { isWritten, viewOf, type RawMessage } from "./message-view.js";
import type { Outbox } from "./outbox.js";
import { isRefusal } from "./places.js";
import type { Presses } from "./presses.js";
import { checked, idOf, placeInPath, placeOf, Refusal, requireApp, type AppReply, type AppRequest } from "./request.js";

const LONGEST_WAIT_S = 30;
const MOST = 100;

const count = (least: number, most: number, usual: number) => z.coerce.number().int().min(least).max(most).default(usual);
const eventQuery = z.strictObject({ after: z.string().optional(), wait: count(0, LONGEST_WAIT_S, 0), limit: count(1, MOST, MOST) });
const messageQuery = z.strictObject({ after: z.string().regex(/^\d{15,22}$/, "must be the id of a message").optional(), limit: count(1, MOST, 50) });

const queryOf = ({ query }: AppRequest): Record<string, string> => Object.fromEntries(query ?? []);

const ownId = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/, "must be letters, digits and . _ : -, at most 100");
const answerSchema = z.strictObject({ text: z.string().trim().min(1).max(2000).optional(), everyone: z.boolean().default(false), close: z.boolean().default(false) });

/** The id of our own for a message, Discord's, and what became of it. */
const posted = ({ id, spec, state, messageId, threadId, used, error }: AppMessage): object => ({
  id, place: spec.place, state: state === "sending" ? "unsure" : state, message: messageId,
  ...(threadId ? { thread: placeOf(threadId) } : {}), ...(used ? { used } : {}), ...(error ? { error } : {}),
});

export class ChatRoutes {
  constructor(private readonly client: any, private readonly events: EventLog, private readonly outbox: Outbox, private readonly presses: Presses) {}

  /** Undefined: not a request for this. */
  async handle(request: AppRequest, app: string): Promise<AppReply | undefined> {
    const { method, path } = request;
    const [resource, place, what, ...more] = path;
    if (more.length > 0) return undefined;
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
    const app = requireApp(name, "chat");
    // Without a cursor: from now on.
    if (after === undefined) return { status: 200, body: { events: [], cursor: cursorAt(lastEvent()) } };
    const n = readCursor(after);
    if (n === undefined) {
      throw new Refusal(410, "what came after this cursor is not all there any more: read the messages of your places again, then go on with this cursor", { cursor: cursorAt(lastEvent()) });
    }
    const { events, upTo } = await this.events.read(name, app, n, { limit, waitMs: wait * 1000 });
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
    const spec = checked(messageSchema, await body());
    return { status: 200, body: posted(await this.outbox.put(app, id, spec, await this.channel(app, idOf(spec.place)))) };
  }

  /** The channel as Discord has it now. Ends the request when the app may not have it. */
  private async channel(name: string, id: string): Promise<any> {
    const app = requireApp(name, "chat");
    let channel: any;
    try {
      channel = await this.client.channels.fetch(id, { force: true });
    } catch (err) {
      if (!isRefusal(err)) throw new Refusal(503, "Discord does not answer");
    }
    if (!channel) throw new Refusal(404, "there is no such place, or the bot cannot see it");
    const where = { id, parentId: channel.isThread() ? channel.parentId : null, guildId: channel.guildId };
    if (!coversPlace(app, where)) throw new Refusal(403, `"${name}" cannot use that place: it is not in its places`);
    return channel;
  }

  private async describe(name: string, id: string): Promise<AppReply> {
    const channel = await this.channel(name, id);
    const isThread = channel.isThread();
    return {
      status: 200,
      body: {
        place: placeOf(id),
        kind: channel.isDMBased() ? "dm" : isThread ? "thread" : "channel",
        name: channel.name ?? null,
        ...(channel.guild ? { server: { place: placeOf(channel.guild.id), name: channel.guild.name } } : {}),
        ...(isThread ? { parent: placeOf(channel.parentId), owner: channel.ownerId ?? null, archived: channel.archived === true } : {}),
        lastMessage: channel.lastMessageId ?? null,
        agent: agentIn(id),
      },
    };
  }

  private async readMessages(name: string, id: string, { after, limit }: z.infer<typeof messageQuery>): Promise<AppReply> {
    await this.channel(name, id);
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const found = (await this.client.rest.get(Routes.channelMessages(id), { query }).catch((err: unknown) => {
      throw isRefusal(err) ? new Refusal(403, "the bot may not read the messages there") : new Refusal(503, "Discord does not answer");
    })) as RawMessage[];
    const messages = [...found].sort((a, b) => compareIds(a.id, b.id));
    return {
      status: 200,
      body: {
        messages: messages.filter(isWritten).map((message) => viewOf(message, this.client.user?.id)),
        // Discord's own notices are left out, so the last one read can be newer than the last one here.
        last: messages.at(-1)?.id ?? after ?? null,
        ...(after ? { more: found.length === limit } : {}),
      },
    };
  }
}

/** What an agent in this place is doing. `none`: no session is open. The next message opens one, with what was said before. */
function agentIn(id: string): object {
  const session = activeSdkSessions().find(({ channelId }) => channelId === id);
  if (!session) return { state: "none" };
  const state = isWaitingForAnswer(id) ? "waiting" : isSdkSessionBusy(id) ? "working" : "idle";
  return { state, model: session.model };
}
