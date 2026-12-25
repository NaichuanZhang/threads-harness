// How much of a subscription is used. The limits belong to the account, not to a
// thread, so the latest report from any session is the right one to show.

import type { ProviderId } from "../providers/types.js";

export interface PlanUsage {
  /** Used share per limit, in percent: `{ label: "5h", percent: 42 }`. */
  windows: { label: string; percent: number }[];
  /** Past the plan's limits, spending paid credits. */
  extra: boolean;
}

const latest = new Map<ProviderId, PlanUsage>();

export function rememberPlanUsage(provider: ProviderId, usage: PlanUsage): void {
  latest.set(provider, usage);
}

export function latestPlanUsage(provider: ProviderId): PlanUsage | undefined {
  return latest.get(provider);
}

/** For the 📊 footer: `plan 5h 42%, week 18%`. */
export function formatPlanUsage(usage: PlanUsage | undefined): string {
  const windows = usage?.windows.map((w) => `${w.label} ${w.percent}%`).join(", ");
  return `plan${windows ? ` ${windows}` : ""}${usage?.extra ? ", using paid credits" : ""}`;
}
