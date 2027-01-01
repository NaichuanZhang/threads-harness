// Who a message is from, as an agent reads it.

import { roleOf } from "../shared/access.js";
import type { StartedBy } from "../shared/thread-events.js";

interface Said {
  text: string;
  userName: string;
  from: StartedBy;
}

/** A name can hold anything, a line in this very form too. */
export const plain = (name: string): string => name.replace(/[\[\]\n\r]+/g, " ").trim();

/** So that no line of it can pass for one of the bot's. */
export const quoted = (text: string): string => (text ? text.split(/\r\n|[\n\r\u2028\u2029]/).map((line) => `> ${line}`).join("\n") : "");

/** With a profile, strangers can write as well. So it says who somebody is, and nothing in a stranger's text can pass for that. */
export function asSaidWithProfile({ text, userName, from }: Said): string {
  if (from.kind !== "person") return `[${from.kind}${from.id ? `: ${from.id}` : ""}]: ${text}`;
  const role = roleOf(from.id);
  return `[${role}: ${plain(userName)}]:${role === "outsider" ? `\n${quoted(text)}` : ` ${text}`}`;
}
