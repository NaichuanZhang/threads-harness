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

/** How a question ended. */
export type HowItSettled = "answered" | "timeout" | "cancelled";

/**
 * Who an agent works for. `agent`: it began by itself, for example when a command it had
 * left running ended. `id`: of the person, or the name of the app.
 */
export type StartedBy = { kind: "person" | "schedule" | "app" | "agent"; id?: string };

/** The tokens are those of the main agent; the cost has its subagents too. */
export interface TurnFigures {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** US dollars. Null where nobody knows, as on a model server or a plan. */
  costUsd: number | null;
  durationMs: number | null;
}

/** Where the agent is. */
export interface ThreadPlace {
  channelId: string;
  parentId?: string | null;
  guildId?: string | null;
}

interface ThreadEvents {
  /** An agent began to work. `ended` follows, unless the bot goes down. */
  started: [event: ThreadPlace & { by: StartedBy }];
  /** What an agent used, a side question's too. It comes with the answer, so after a turn that somebody stopped it can be late, and after a crash it is missing. */
  used: [event: ThreadPlace & { figures: TurnFigures }];
  /** An agent's turn is over. `stopped`: somebody stopped it, or it ran too long. */
  answered: [event: { channelId: string; reply: string; error?: string; stopped?: true }];
  /** An agent stopped working, or refused to begin, and then there is no `by`. Unlike `answered`, this comes however it ended, once each time. Not when the bot goes down. */
  ended: [event: ThreadPlace & { how: HowItEnded; by?: StartedBy }];
  /** An agent asks something, and waits. `askedIn`: the channel, also when a side question asks, which goes by a key of its own. */
  asking: [event: { channelId: string; askedIn: string; question: string; options: string[] }];
  /** It waits no more: somebody answered, the time ran out, or the agent was stopped. Once for each `asking`, unless the bot goes down. */
  settled: [event: { askedIn: string; how: HowItSettled }];
}

export const threadEvents = new EventEmitter<ThreadEvents>();
