// How a tool that is a program is written down: in data/config.json for apps and guests,
// and in plugin.json. How it runs is in command-tool.ts. This one imports nothing of the
// bot, because the config is read by everything else.

import { z } from "zod";

/** One input. Deliberately small: enough to validate what the model sends. */
const toolInput = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("string"),
    description: z.string().default(""),
    enum: z.array(z.string().min(1)).min(1).optional(),
    maxLength: z.number().int().positive().max(4000).default(500),
    optional: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal("integer"),
    description: z.string().default(""),
    min: z.number().int().default(0),
    max: z.number().int().default(1_000_000),
    optional: z.boolean().default(false),
  }),
]);

export const commandToolSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "must be lowercase letters, digits and _"),
  description: z.string().min(1),
  /** Program and fixed arguments. Never a shell line; the model's input arrives as JSON on stdin. */
  command: z.array(z.string().min(1)).min(1),
  input: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "must be lowercase letters, digits and _"), toolInput).default({}),
});

export type CommandTool = z.infer<typeof commandToolSchema>;
