// The rows of the messages that apps have posted.

import { randomBytes } from "node:crypto";
import { getDb } from "../db/index.js";
import type { MessageSpec } from "./message-spec.js";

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
  readonly threadId: string | null;
  /** The button after which none of them works any more. */
  readonly used: string | null;
  readonly error: string | null;
  /** When it was sent or changed. */
  readonly at: number;
}

type Row = { n: number; app: string; id: string; spec: string; state: MessageState; nonce: string; message_id: string | null; thread_id: string | null; used: string | null; error: string | null; at: number };

const read = (row: unknown): AppMessage | undefined => {
  if (!row) return undefined;
  const { spec, message_id, thread_id, ...rest } = row as Row;
  return { ...rest, spec: JSON.parse(spec) as MessageSpec, messageId: message_id, threadId: thread_id };
};

export const getMessage = (app: string, id: string): AppMessage | undefined =>
  read(getDb().prepare("SELECT * FROM app_messages WHERE app = ? AND id = ?").get(app, id));

export const getMessageByNumber = (n: number): AppMessage | undefined => read(getDb().prepare("SELECT * FROM app_messages WHERE n = ?").get(n));

/** Whose message this is, when an app posted it. Discord tells of a new one before it answers whoever sent it, so then only the nonce is known. */
export const findPosted = (messageId: string, nonce: string | undefined): AppMessage | undefined =>
  read(getDb().prepare("SELECT * FROM app_messages WHERE message_id = ? OR nonce = ?").get(messageId, nonce ?? messageId));

export function addAppMessage(app: string, id: string, spec: MessageSpec): AppMessage {
  const nonce = randomBytes(12).toString("hex");
  getDb().prepare("INSERT INTO app_messages (app, id, spec, state, nonce, at) VALUES (?, ?, ?, 'sending', ?, ?)").run(app, id, JSON.stringify(spec), nonce, Date.now());
  return getMessage(app, id)!;
}

export function saveMessage(message: AppMessage): AppMessage {
  const { n, spec, state, messageId, threadId, used, error, at } = message;
  getDb()
    .prepare("UPDATE app_messages SET spec = ?, state = ?, message_id = ?, thread_id = ?, used = ?, error = ?, at = ? WHERE n = ?")
    .run(JSON.stringify(spec), state, messageId, threadId, used, error, at, n);
  return message;
}

export function pruneAppMessages(now = Date.now()): void {
  getDb().prepare("DELETE FROM app_messages WHERE at < ?").run(now - RETENTION_MS);
}
