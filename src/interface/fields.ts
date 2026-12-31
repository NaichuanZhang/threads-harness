// Times such as "10m", and lines of text, as apps and plugins send them.

import { z } from "zod";

export const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export type Span = readonly [least: number, longest: number];

/** Undefined when it is no time, or not within the span. */
export function waitMs(text: string, [least, longest]: Span): number | undefined {
  const [, count, unit] = /^(\d{1,6})([smhd])$/.exec(text) ?? [];
  const ms = Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
  return ms >= least && ms <= longest ? ms : undefined;
}

export function waitText(ms: number): string {
  if (ms === 0) return "0s";
  const unit = (["d", "h", "m"] as const).find((one) => ms % UNIT_MS[one] === 0) ?? "s";
  return `${ms / UNIT_MS[unit]}${unit}`;
}

/** Items are shown as lines of a list. */
export const oneLine = (longest: number) =>
  z.string().trim().min(1).max(longest).regex(/^[^\r\n\u2028\u2029]*$/, "must be one line");
