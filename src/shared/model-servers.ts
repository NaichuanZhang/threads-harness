// More model servers, from `modelServers` in data/config.json: anything that speaks
// Anthropic's Messages API (`/v1/messages`) or OpenAI's Responses API (`/v1/responses`),
// such as a gateway, a hosted provider or a second local server. Which ones exist is
// the operator's choice, so none is named in code. How a conversation runs on one:
// local-model.ts.

import { z } from "zod";

/** Words that already mean something where a server's name can be typed. A test compares them with the providers. */
const RESERVED_NAMES = [
  "local", "auto", "router", "cloud", "claude", "codex",
  "opus", "sonnet", "haiku", "fable", "mythos",
];

/** Which API a server speaks. It decides which agent runs on it: see `serverProtocol` in providers/types.ts. */
const SERVER_PROTOCOLS = ["anthropic", "openai-responses"] as const;
export type ServerProtocol = (typeof SERVER_PROTOCOLS)[number];

const modelServer = z.strictObject({
  /** With or without a trailing /v1. */
  baseUrl: z.url({ protocol: /^https?$/ }),
  protocol: z.enum(SERVER_PROTOCOLS).default("anthropic"),
  model: z.string().min(1),
  /** `${NAME}` is read from the environment. Leave it out for a server without a key. */
  apiKey: z.string().min(1).optional(),
  contextTokens: z.number().int().positive().default(32768),
  maxOutputTokens: z.number().int().positive().default(8192),
  /** Short prompt and few tools. Unset: decided by the context size. */
  lean: z.boolean().optional(),
  emoji: z.string().min(1).default("🔌"),
  /** For people choosing a model. */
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
