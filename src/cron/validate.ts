// Checks a job, or a change to one, that arrives over HTTP (on the control
// socket) before it is stored.

import { Cron } from "croner";
import { z } from "zod";
import { serverNotModelNote } from "../shared/local-model.js";
import type { CronJobCreate, CronJobPatch } from "./types.js";

const schedule = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("at"),
    timestamp: z
      .number()
      .int()
      .refine((ms) => ms > Date.now(), "must be in the future, in milliseconds since 1970"),
  }),
  z.object({ type: z.literal("every"), intervalMs: z.number().int().positive() }),
  z
    .object({ type: z.literal("cron"), expression: z.string().min(1), tz: z.string().optional() })
    .refine(({ expression, tz }) => isCronExpression(expression, tz), "not a valid cron expression or time zone"),
]);

/** A model server is not a model: the job would run on the main one. */
const model = z.string().superRefine((name, ctx) => {
  const note = serverNotModelNote(name);
  if (note) ctx.addIssue(note);
});

const payload = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("systemEvent"), text: z.string().min(1) }),
  z.object({
    kind: z.literal("agentTurn"),
    message: z.string().min(1),
    model: model.optional(),
  }),
]);

const delivery = z.object({ channelId: z.string().min(1), mentionUser: z.string().optional() });

const jobSchema = z.looseObject({
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  schedule,
  payload,
  delivery: delivery.optional(),
});

/** Every field a change may set. Others, such as `id` or `state`, are dropped. */
const patchSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  schedule: schedule.optional(),
  payload: payload.optional(),
  delivery: delivery.optional(),
  deleteAfterRun: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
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

/** Throws an Error with a readable message when `input` would break the job. */
export function parseCronJobPatch(input: unknown): CronJobPatch {
  const result = patchSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid cron job change: ${z.prettifyError(result.error)}`);
  return result.data;
}
