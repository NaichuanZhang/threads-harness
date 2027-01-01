// Who answers guests, in a guest thread or on a guest server: the bot's own connection, or
// the model server the entry names. Never another one instead: that would change who reads what the guests write.

import type Anthropic from "@anthropic-ai/sdk";
import { hasDirectApi } from "../providers/claude/auth.js";
import { serverClient } from "../providers/claude/client.js";
import { claude } from "../providers/claude/index.js";
import { OWN_CONNECTION, type GuestServer, type GuestThread } from "../shared/config.js";
import { getModelServer, hideAddress, serverAgent, serverNamed, serverProblem } from "../shared/local-model.js";
import { resolveModelFor } from "../shared/models.js";
import { effortTaken, type EffortLevel } from "../shared/server-effort.js";
import { askAboutUnlisted } from "../shared/server-list-refresh.js";

/** Room for an answer. A model that reasons first needs more than the answer takes. */
const SERVER_MAX_TOKENS = 8000;
/** A server can have to load its model first. Longer than this, Node waits for no answer. */
const SERVER_TIMEOUT_MS = 5 * 60_000;

export interface Answerer {
  model: string;
  effort?: EffortLevel;
  /** Absent: the bot's own. */
  client?: Pick<Anthropic, "messages">;
  maxTokens?: number;
  timeoutMs?: number;
  /** What it said, fit for the thread and the log: a server can quote its key or its address. */
  clean: (said: string) => string;
}

type Entry = Pick<GuestThread, "server" | "model" | "effort">;

/** The model server that answers. Undefined: the bot's own connection does. */
export function serverFor({ server }: Entry): string | undefined {
  return server && server !== OWN_CONNECTION ? (serverNamed(server) ?? server) : undefined;
}

/** Why the entry's server cannot answer guests, in words for the operator. Undefined when it can. */
function problemOf(name: string): string | undefined {
  // First, or it would say that Codex is missing.
  if (serverAgent(name) !== claude) return `Model server \`${name}\` does not speak the Anthropic API, which guests need.`;
  return serverProblem(name);
}

/** Throws when the entry names a server that cannot answer. */
export async function answeredBy(entry: Entry): Promise<Answerer> {
  if (!serverFor(entry)) return { model: entry.model || resolveModelFor(claude), effort: entry.effort, clean: (said) => said };
  await askAboutUnlisted(entry.server);
  const name = serverFor(entry)!;
  const problem = problemOf(name);
  if (problem) throw new Error(problem);
  const server = getModelServer(name);
  return {
    model: server.model,
    // Where nobody has said which levels its model takes, the entry's word counts.
    effort: entry.effort && server.efforts ? effortTaken(server, entry.effort) : entry.effort,
    client: serverClient(server),
    maxTokens: Math.min(SERVER_MAX_TOKENS, server.maxOutputTokens),
    timeoutMs: SERVER_TIMEOUT_MS,
    clean: (said) => hideAddress(said, server),
  };
}

/** An error fit for the log as well, which /logs shows in Discord. */
export function cleanError(err: unknown, { clean }: Pick<Answerer, "clean">): Error {
  const { message, stack = "" } = err instanceof Error ? err : new Error(String(err));
  return Object.assign(new Error(clean(message)), { stack: clean(stack) });
}

/** For the start: otherwise a guest is the first to notice a wrong name or a missing key. */
export function guestWarnings({ guestThreads, guestServers }: { guestThreads: readonly GuestThread[]; guestServers: readonly GuestServer[] }): string[] {
  const entries = [
    ...guestThreads.map((entry) => ({ what: "A guest thread", server: serverFor(entry) })),
    ...guestServers.map((entry) => ({ what: "A guest server", server: serverFor(entry) })),
  ];
  const problems = entries.flatMap(({ what, server }) => {
    const problem = server && problemOf(server);
    return problem ? [`${what} answers with its error notice. ${problem}`] : [];
  });
  const needsKey = entries.some(({ server }) => !server) && !hasDirectApi();
  return needsKey ? [...problems, "Guest threads and guest servers need a Claude API key. They answer with their error notice."] : problems;
}
