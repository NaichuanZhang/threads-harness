// What happens in the conversations, for whoever wants to tell a person about it.

import { EventEmitter } from "node:events";

interface ThreadEvents {
  /** An agent's turn is over. `stopped`: somebody stopped it, or it ran too long. */
  answered: [event: { channelId: string; reply: string; error?: string; stopped?: true }];
  /** An agent asks something, and waits. */
  asking: [event: { channelId: string; question: string; options: string[] }];
}

export const threadEvents = new EventEmitter<ThreadEvents>();
