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

/** Another model of a server. What it leaves out is as for the server. */
const serverModel = z.strictObject({
  model: z.string().min(1),
  contextTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  lean: z.boolean().optional(),
  description: z.string().max(200).optional(),
});

/** Where a server lists its models, and which of them to offer. */
const modelList = z.strictObject({
  /** Unset: `/v1/models` at the server's address. */
  url: z.url({ protocol: /^https?$/ }).optional(),
  /** Only those with this `owned_by`: some lists have models that need another key. */
  ownedBy: z.string().min(1).optional(),
});

const modelServer = z.strictObject({
  /** With or without a trailing /v1. */
  baseUrl: z.url({ protocol: /^https?$/ }),
  protocol: z.enum(SERVER_PROTOCOLS).default("anthropic"),
  /** The one that the server's name alone stands for. */
  model: z.string().min(1),
  /** More of them, each chosen as `<server>/<name>`. */
  models: z
    .record(z.string().regex(/^[a-z0-9][a-z0-9.-]{0,31}$/, "must be 1-32 lowercase letters, digits, dots or -"), serverModel)
    .default({}),
  /** Also those the server lists itself, each chosen as `<server>/<id>`. See server-lists.ts. */
  modelList: z
    .union([z.boolean().transform((isOn): z.infer<typeof modelList> | undefined => (isOn ? {} : undefined)), modelList])
    .optional(),
  /** `${NAME}` is read from `.env`. Leave it out for a server without a key. */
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
