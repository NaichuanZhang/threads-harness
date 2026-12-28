// When a conversation is summarised, as people set and see it: a share of the
// model's whole window. Each agent turns that into what it understands.

/**
 * A number: percent of the model's window.
 * "usual": nobody chose one, so it goes by the size of the model.
 * "env": the operator's two variables in .env, which mean something else (sdk/env.ts).
 */
export type CompactAt = number | "usual" | "env";

export const USUAL_PERCENT = 70;
/** Each request sends the whole conversation, so a large model costs more long before it is full. */
export const USUAL_MOST = 300_000;

/** With less than this share of the limit left after a summary, the next one comes after a few tool calls. */
const LITTLE_ROOM_SHARE = 1 / 3;

/** Does a conversation that still fills `after` tokens right after a summary fill up again at once? */
export function hasLittleRoom(limit: number, after: number): boolean {
  return limit - after < limit * LITTLE_ROOM_SHARE;
}

/** The lowest limit that leaves enough room when `after` tokens stay. */
export const leastFor = (after: number): number => Math.ceil(after * 1.5);

/** At how many tokens, before an agent's own bounds. */
export function wantedTokens(window: number, at: number | "usual"): number {
  if (at === "usual") return Math.min(Math.round((window * USUAL_PERCENT) / 100), USUAL_MOST);
  return Math.round((window * at) / 100);
}

/** Would another share leave clearly more room? */
export const canGoHigher = (limit: number | undefined, most: number | undefined): boolean =>
  limit !== undefined && most !== undefined && limit < most * 0.9;

export const RAISE_IT = "Set a higher share with `/autocompact`.";
