// Extra MCP servers for every session, from `mcpServers` in data/config.json.

import { z } from "zod";

/** The bot's own tools are served under this name, so nothing else may use it. */
const RESERVED_NAME = "discordclaw";

const stringMap = z.record(z.string(), z.string());

const stdioServer = z.strictObject({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: stringMap.default({}),
  /** One process for all sessions instead of one each, see sdk/shared-mcp.ts. */
  shared: z.boolean().optional(),
});

export type StdioMcpServer = z.infer<typeof stdioServer>;

export const mcpServersSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_-]+$/, "may only contain letters, digits, - and _"),
    z.union([
      stdioServer,
      z.strictObject({
        type: z.enum(["http", "sse"]),
        url: z.url(),
        headers: stringMap.default({}),
      }),
    ]),
  )
  .refine((servers) => !(RESERVED_NAME in servers), `"${RESERVED_NAME}" is the bot's own server`)
  .default({});

export type McpServers = z.infer<typeof mcpServersSchema>;

export interface ResolvedMcpServers {
  servers: McpServers;
  /** Servers left out because a variable they refer to is not set. */
  skipped: Array<{ server: string; variable: string }>;
}

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Fill `${NAME}` in every value from the environment, so keys stay in `.env`.
 * A server that refers to an unset variable is skipped: started with an empty
 * key it would fail later, and less clearly.
 */
export function resolveMcpServers(
  servers: McpServers,
  env: Record<string, string | undefined>,
): ResolvedMcpServers {
  const resolved: McpServers = {};
  const skipped: ResolvedMcpServers["skipped"] = [];

  for (const [server, config] of Object.entries(servers)) {
    const missing = [...JSON.stringify(config).matchAll(VARIABLE)].find(([, name]) => !env[name]);
    if (missing) skipped.push({ server, variable: missing[1] });
    else resolved[server] = fillVariables(config, env);
  }
  return { servers: resolved, skipped };
}

function fillVariables<T>(value: T, env: Record<string, string | undefined>): T {
  if (typeof value === "string") {
    return value.replace(VARIABLE, (_, name: string) => env[name] ?? "") as T;
  }
  if (Array.isArray(value)) return value.map((item) => fillVariables(item, env)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillVariables(item, env)]),
    ) as T;
  }
  return value;
}
