// More model servers, from `modelServers` in data/config.json: anything that speaks
// Anthropic's Messages API (`/v1/messages`) or OpenAI's Responses API (`/v1/responses`),
// such as a gateway, a hosted provider or a second local server. Which ones exist is
// the operator's choice, so none is named in code. How a conversation runs on one:
// local-model.ts.

import { z } from "zod";

import { EFFORT_LEVELS } from "./server-effort.js";

/** The server from `localLlm`, which needs no entry in `modelServers`, and can have none. */
export const LOCAL_SERVER = "local";

/** Words that already mean something where a server's name can be typed. A test compares them with the providers. */
const RESERVED_NAMES = [
  LOCAL_SERVER, "auto", "router", "cloud", "claude", "codex",
  "opus", "sonnet", "haiku", "fable", "mythos",
];

/** Which API a server speaks. It decides which agent runs on it: see `serverProtocol` in providers/types.ts. */
const SERVER_PROTOCOLS = ["anthropic", "openai-responses"] as const;
export type ServerProtocol = (typeof SERVER_PROTOCOLS)[number];

/** The least that Anthropic's API takes. */
export const LEAST_THINKING = 1024;

const DEFAULT_MAX_OUTPUT = 8192;

/** How a model thinks. Left out, the request says what Claude's agent says by itself for it, and no level can be chosen. */
const thinking = {
  /** The levels of `/effort` that the model takes. None: it is never sent one. */
  efforts: z.array(z.enum(EFFORT_LEVELS)).optional(),
  /** Asks for thinking, with so many tokens of a reply at most. Some models never think without. 0: off, for a model of a server that has it on. */
  thinkingTokens: z.union([z.literal(0), z.number().int().min(LEAST_THINKING)]).optional(),
};

/** Another model of a server. What it leaves out is as for the server. */
const serverModel = z.strictObject({
  model: z.string().min(1),
  contextTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  ...thinking,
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
  maxOutputTokens: z.number().int().positive().default(DEFAULT_MAX_OUTPUT),
  ...thinking,
  /** Short prompt and few tools. Unset: decided by the context size. */
  lean: z.boolean().optional(),
  emoji: z.string().min(1).default("🔌"),
  /** For people choosing a model. */
  description: z.string().max(200).default(""),
}).superRefine(({ models, ...server }, { addIssue }) => {
  const { protocol } = server;
  // What a model has from the server is made to fit, see thinkingFor().
  const entries = [{ path: [] as string[], ...server }, ...Object.entries(models).map(([name, model]) => ({ maxOutputTokens: server.maxOutputTokens, ...model, path: ["models", name] }))];
  for (const { path, efforts, thinkingTokens, maxOutputTokens } of entries) {
    const problem = (field: string, message: string) => addIssue({ code: "custom", path: [...path, field], message });
    if (protocol !== "anthropic") {
      if (efforts) problem("efforts", "only works with the protocol anthropic");
      if (thinkingTokens) problem("thinkingTokens", "only works with the protocol anthropic");
    } else if (thinkingTokens && thinkingTokens >= maxOutputTokens) {
      problem("thinkingTokens", `has to be less than maxOutputTokens, which is ${maxOutputTokens} there: thinking is a part of the reply`);
    }
  }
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

/**
 * How much of its reply a model can think, when only its server says something about that.
 * Less where its reply is shorter than that of the server's own model, and maybe nothing.
 */
export function thinkingFor(ofServer: number | undefined, maxOutputTokens: number): number | undefined {
  if (!ofServer || ofServer < maxOutputTokens) return ofServer;
  const half = Math.floor(maxOutputTokens / 2);
  return half >= LEAST_THINKING ? half : undefined;
}
