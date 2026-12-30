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

interface ThreadEvents {
  /** An agent began to work. `ended` follows, unless the bot goes down. */
  started: [event: { channelId: string; by: StartedBy }];
  /** What an agent used, a side question's too. It comes with the answer, so after a turn that somebody stopped it can be late, and after a crash it is missing. */
  used: [event: { channelId: string; figures: TurnFigures }];
  /** An agent's turn is over. `stopped`: somebody stopped it, or it ran too long. */
  answered: [event: { channelId: string; reply: string; error?: string; stopped?: true }];
  /** An agent stopped working. Unlike `answered`, this comes however it ended, once each time. Not when the bot goes down. */
  ended: [event: { channelId: string; how: HowItEnded; by?: StartedBy }];
  /** An agent asks something, and waits. */
  asking: [event: { channelId: string; question: string; options: string[] }];
}

export const threadEvents = new EventEmitter<ThreadEvents>();
