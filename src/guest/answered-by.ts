// Who answers in a guest thread: the bot's own connection, or the model server its entry
// names. Never another one instead: that would change who reads what the guests write.

import type Anthropic from "@anthropic-ai/sdk";
import { serverClient } from "../providers/claude/client.js";
import { claude } from "../providers/claude/index.js";
import type { GuestThread } from "../shared/config.js";
import { getModelServer, hideAddress, serverAgent, serverNamed, serverProblem } from "../shared/local-model.js";
import { resolveModelFor } from "../shared/models.js";
import { askAboutUnlisted } from "../shared/server-list-refresh.js";

/** Room for an answer. A model that reasons first needs more than the answer takes. */
const SERVER_MAX_TOKENS = 8000;
/** A server can have to load its model first. Longer than this, Node waits for no answer. */
const SERVER_TIMEOUT_MS = 5 * 60_000;

export interface Answerer {
  model: string;
  /** Absent: the bot's own. */
  client?: Pick<Anthropic, "messages">;
  maxTokens?: number;
  timeoutMs?: number;
  /** What it said, fit for the thread and the log: a server can quote its key or its address. */
  clean: (said: string) => string;
}

const nameOf = ({ server }: GuestThread): string => serverNamed(server) ?? server;

/** Why the entry's server cannot answer guests, in words for the operator. Undefined when it can. */
function problemOf(name: string): string | undefined {
  // First, or it would say that Codex is missing.
  if (serverAgent(name) !== claude) return `Model server \`${name}\` does not speak the Anthropic API, which guest threads need.`;
  return serverProblem(name);
}

/** Throws when the entry names a server that cannot answer. */
export async function answeredBy(thread: GuestThread): Promise<Answerer> {
  if (!thread.server) return { model: thread.model || resolveModelFor(claude), clean: (said) => said };
  await askAboutUnlisted(thread.server);
  const name = nameOf(thread);
  const problem = problemOf(name);
  if (problem) throw new Error(problem);
  const server = getModelServer(name);
  return {
    model: server.model,
    client: serverClient(server),
    maxTokens: Math.min(SERVER_MAX_TOKENS, server.maxOutputTokens),
    timeoutMs: SERVER_TIMEOUT_MS,
    clean: (said) => hideAddress(said, server),
  };
}

/** For the start: otherwise a guest is the first to notice a wrong name or a missing key. */
export function guestServerWarnings(threads: readonly GuestThread[]): string[] {
  return threads.flatMap((thread) => {
    const problem = thread.server && problemOf(nameOf(thread));
    return problem ? [`A guest thread answers with its error notice. ${problem}`] : [];
  });
}
