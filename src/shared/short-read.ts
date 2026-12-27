// ---------------------------------------------------------------------------
// Another thread in short: what people wrote, and how each of the agent's turns
// ended. Progress lines, and what the agent said while it still worked, only cost
// the reader tokens.
//
// Told apart by the lines the bot posts itself: a tool line (sdk/activity.ts)
// means that what came before it was not the end, and the usage footer ends a turn.
// ---------------------------------------------------------------------------

import { cardText } from "./message-text.js";

export interface ReadableMessage {
  content?: string;
  author?: { id?: string };
  attachments?: { size?: number };
  components?: readonly unknown[];
  poll?: unknown;
  /** Written by Discord, such as that the thread has another name. */
  system?: boolean;
}

const TOOL_LINE = /^-# (⚙️|✅|⚠️) /u;
const FOOTER = /^-# 📊 /u;

const isSmallPrint = (content: string) => content.split("\n").every((line) => line.trim() === "" || line.startsWith("-# "));

/** The messages worth reading, in the order they were given: the newest first, as Discord returns them. */
export function shortRead<M extends ReadableMessage>(messages: M[], botId: string | undefined): M[] {
  const kept = new Set<M>();
  /** What the agent said since its last tool call, and before it. */
  let last: M[] = [];
  let before: M[] = [];
  const endTurn = () => {
    // An agent can say its last word and then still call a tool.
    for (const message of last.length > 0 ? last : before) kept.add(message);
    last = [];
    before = [];
  };

  for (const message of [...messages].reverse()) {
    // Its text would pass for somebody's words: that of a new name is the name.
    if (message.system) continue;
    const content = message.content ?? "";
    if (!botId || message.author?.id !== botId) {
      endTurn();
      kept.add(message);
    } else if (message.attachments?.size || message.poll || cardText(message.components ?? [])) {
      kept.add(message);
    } else if (!isSmallPrint(content)) {
      last = [...last, message];
    } else if (TOOL_LINE.test(content) && last.length > 0) {
      before = last;
      last = [];
    } else if (FOOTER.test(content)) {
      endTurn();
    }
  }
  endTurn();
  return messages.filter((message) => kept.has(message));
}
