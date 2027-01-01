// How often somebody was answered today. One row in `config` per kind, which starts again every day.

import { getConfig, setConfig } from "../db/index.js";

export type LimitState = "ok" | "reached" | "over";

export const dayOf = (now: Date): string => now.toLocaleDateString("en-CA");

/** One more after `count` today. "reached" comes once a day, for the notice, and "over" is not counted. */
export function limitState(count: number, limit: number): LimitState {
  if (count > limit) return "over";
  return count === limit ? "reached" : "ok";
}

/** Count one for this person. `key` says what is counted. */
export function countToday(key: string, userId: string, limit: number, now: Date = new Date()): LimitState {
  const day = dayOf(now);
  const saved = JSON.parse(getConfig(key) ?? "{}") as { day?: string; counts?: Record<string, number> };
  const counts = saved.day === day ? (saved.counts ?? {}) : {};
  const count = counts[userId] ?? 0;
  const state = limitState(count, limit);
  if (state !== "over") setConfig(key, JSON.stringify({ day, counts: { ...counts, [userId]: count + 1 } }));
  return state;
}
