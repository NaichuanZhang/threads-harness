// Checks a job that arrives over HTTP (dashboard or control socket) before it is stored.

import { Cron } from "croner";
import { z } from "zod";
import type { CronJobCreate } from "./types.js";

const schedule = z.discriminatedUnion("type", [
  z.object({ type: z.literal("at"), timestamp: z.number().int().positive() }),
  z.object({ type: z.literal("every"), intervalMs: z.number().int().positive() }),
  z
    .object({ type: z.literal("cron"), expression: z.string().min(1), tz: z.string().optional() })
    .refine(({ expression, tz }) => isCronExpression(expression, tz), "not a valid cron expression or time zone"),
]);

const payload = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("systemEvent"), text: z.string().min(1) }),
  z.object({
    kind: z.literal("agentTurn"),
    message: z.string().min(1),
    model: z.string().optional(),
  }),
]);

const jobSchema = z.looseObject({
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  schedule,
  payload,
  delivery: z
    .object({ channelId: z.string().min(1), mentionUser: z.string().optional() })
    .optional(),
});

function isCronExpression(expression: string, timezone?: string): boolean {
  try {
    return new Cron(expression, { timezone }).nextRun() !== null;
  } catch {
    return false;
  }
}

/** Throws an Error with a readable message when `input` is not a usable job. */
export function parseCronJobCreate(input: unknown): CronJobCreate {
  const result = jobSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid cron job: ${z.prettifyError(result.error)}`);
  return result.data;
}
