// What happens in the conversations, for whoever wants to tell a person about it.

import { EventEmitter } from "node:events";

/**
 * How a session stopped working.
 *
 * done    the turn ended well
 * error   it failed, or never began
 * person  somebody stopped it
 * limit   it ran too long
 */
export type HowItEnded = "done" | "error" | "person" | "limit";

interface ThreadEvents {
  /** An agent's turn is over. `stopped`: somebody stopped it, or it ran too long. */
  answered: [event: { channelId: string; reply: string; error?: string; stopped?: true }];
  /** An agent stopped working. Unlike `answered`, this comes however it ended, once each time. Not when the bot goes down. */
  ended: [event: { channelId: string; how: HowItEnded }];
  /** An agent asks something, and waits. */
  asking: [event: { channelId: string; question: string; options: string[] }];
}

export const threadEvents = new EventEmitter<ThreadEvents>();
