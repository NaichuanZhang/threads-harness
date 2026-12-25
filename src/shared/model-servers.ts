// Extra model servers, from `modelServers` in data/config.json: anything that
// speaks Anthropic's Messages API (`/v1/messages`), such as a gateway, a hosted
// provider or a second local server. Which ones exist is the operator's choice,
// so no server is named in code. How a session runs on one: local-model.ts.

import { z } from "zod";

/** Words that already mean something where a server name can be typed. */
const RESERVED_NAMES = [
  "local", "auto", "router", "cloud", "claude", "codex",
  "opus", "sonnet", "haiku", "fable", "mythos",
];

const modelServer = z.strictObject({
  /** With or without a trailing /v1. */
  baseUrl: z.url({ protocol: /^https?$/ }),
  model: z.string().min(1),
  /** `${NAME}` is read from the environment. Leave it out for a server without a key. */
  apiKey: z.string().min(1).optional(),
  contextTokens: z.number().int().positive().default(32768),
  maxOutputTokens: z.number().int().positive().default(8192),
  /** Short prompt and few tools. Unset = decided by the context size. */
  lean: z.boolean().optional(),
  emoji: z.string().min(1).default("🔌"),
  /** Shown to people choosing a model. */
  description: z.string().max(200).default(""),
});

export const modelServersSchema = z
  .record(
    // Two characters at least, like every `[model]` prefix.
    z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/, "must be 2-32 lowercase letters, digits or -"),
    modelServer,
  )
  .refine((servers) => !RESERVED_NAMES.some((name) => name in servers), {
    error: `these names are taken: ${RESERVED_NAMES.join(", ")}`,
  })
  .default({});

export type ModelServers = z.infer<typeof modelServersSchema>;
