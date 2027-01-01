// The rows of the messages that apps have posted.

import { randomBytes } from "node:crypto";
import { getDb } from "../db/index.js";
import { contentOf, type MessageSpec } from "./message-spec.js";
import { placeOf } from "./request.js";

/** As long nothing with the same id is sent again, and its buttons work. Counted from the last change. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * sending  handed to Discord, and nobody knows yet whether it arrived
 * sent     it did
 * failed   it did not
 * deleted  it did, and somebody has deleted it
 */
export type MessageState = "sending" | "sent" | "failed" | "deleted";

export interface AppMessage {
  /** In the ids of its buttons. */
  readonly n: number;
  readonly app: string;
  /** The app's own id for it. */
  readonly id: string;
  readonly spec: MessageSpec;
  readonly state: MessageState;
  /** Discord does not take a second message with the same one for a few minutes. */
  readonly nonce: string;
  readonly messageId: string | null;
  /** Where it is: its place, or its own post in a forum. */
  readonly channelId: string | null;
  readonly threadId: string | null;
  /** The button after which none of them works any more. */
  readonly used: string | null;
  /** A change was sent, and nobody knows whether Discord made it. */
  readonly inDoubt: boolean;
  readonly error: string | null;
  /** When it was sent or changed. */
  readonly at: number;
}

type Row = {
  n: number; app: string; id: string; spec: string; state: MessageState; nonce: string; message_id: string | null; channel_id: string | null;
  thread_id: string | null; used: string | null; in_doubt: number; error: string | null; at: number;
};

const read = (row: unknown): AppMessage | undefined => {
  if (!row) return undefined;
  const { spec, message_id, channel_id, thread_id, in_doubt, ...rest } = row as Row;
  // One from before a field was added has to be the same as one that leaves it out now.
  return { ...rest, spec: { previews: true, ...(JSON.parse(spec) as Omit<MessageSpec, "previews">) }, messageId: message_id, channelId: channel_id, threadId: thread_id, inDoubt: in_doubt === 1 };
};

export const getMessage = (app: string, id: string): AppMessage | undefined =>
  read(getDb().prepare("SELECT * FROM app_messages WHERE app = ? AND id = ?").get(app, id));

export const getMessageByNumber = (n: number): AppMessage | undefined => read(getDb().prepare("SELECT * FROM app_messages WHERE n = ?").get(n));

/** Whose message this is, when an app posted it. */
export const findPosted = (messageId: string): AppMessage | undefined => read(getDb().prepare("SELECT * FROM app_messages WHERE message_id = ?").get(messageId));

export function addAppMessage(app: string, id: string, spec: MessageSpec): AppMessage {
  const nonce = randomBytes(12).toString("hex");
  getDb().prepare("INSERT INTO app_messages (app, id, spec, state, nonce, at) VALUES (?, ?, ?, 'sending', ?, ?)").run(app, id, JSON.stringify(spec), nonce, Date.now());
  return getMessage(app, id)!;
}

/** One that is there already. In doubt, because what it says now is not in the spec. */
export function adoptMessage(app: string, id: string, spec: MessageSpec, messageId: string, channelId: string): AppMessage {
  return saveMessage({ ...addAppMessage(app, id, spec), state: "sent", messageId, channelId, inDoubt: true });
}

export function saveMessage(message: AppMessage): AppMessage {
  const { n, spec, state, messageId, channelId, threadId, used, inDoubt, error, at } = message;
  getDb()
    .prepare("UPDATE app_messages SET spec = ?, state = ?, message_id = ?, channel_id = ?, thread_id = ?, used = ?, in_doubt = ?, error = ?, at = ? WHERE n = ?")
    .run(JSON.stringify(spec), state, messageId, channelId, threadId, used, inDoubt ? 1 : 0, error, at, n);
  return message;
}

/** Only a message that is on its way, or whose receipt was lost, can still arrive. */
const arrived = (n: number, messageId: string, channelId: string): void =>
  void getDb()
    .prepare("UPDATE app_messages SET state = 'sent', message_id = ?, channel_id = ?, thread_id = ? WHERE n = ? AND state = 'sending'")
    .run(messageId, channelId, messageId === channelId ? messageId : null, n);

/** Somebody has pressed a button of it, so it is there. */
export const noteSeen = arrived;

/**
 * The bot's own message, as Discord reports it. That comes before the answer to whoever
 * sent it, or instead of it. A post in a forum is known by where it is and what it says.
 */
export function noteArrival({ id, channelId, nonce, forumId, text }: { id: string; channelId: string; nonce?: string; forumId?: string; text: string }): void {
  const sending = getDb().prepare("SELECT * FROM app_messages WHERE state = 'sending'").all().map(read) as AppMessage[];
  const found = sending.find((one) => (nonce ? one.nonce === nonce : forumId !== undefined && one.spec.place === placeOf(forumId) && contentOf(one.spec) === text));
  if (found) arrived(found.n, id, channelId);
}

/** Somebody deleted these messages. */
export function noteDeleted(ids: readonly string[]): void {
  const mark = getDb().prepare("UPDATE app_messages SET state = 'deleted' WHERE state = 'sent' AND message_id = ?");
  for (const id of ids) mark.run(id);
}

/** Somebody deleted a channel, thread or post, with everything in it. The message a thread was opened on is not in it. */
export const noteChannelDeleted = (id: string): void => void getDb().prepare("UPDATE app_messages SET state = 'deleted' WHERE state = 'sent' AND channel_id = ?").run(id);

export function pruneAppMessages(now = Date.now()): void {
  getDb().prepare("DELETE FROM app_messages WHERE at < ?").run(now - RETENTION_MS);
}
