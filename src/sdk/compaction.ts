// ---------------------------------------------------------------------------
// At how many tokens a conversation is summarised
//
// Each agent counts in its own way (`Compaction` in providers/types.ts), each model
// takes a different amount, and a model server has limits of its own. This puts them
// together, for everything that shows the limit or compares with it.
// ---------------------------------------------------------------------------

import { setUpProviders } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import { fmtSize } from "../shared/format.js";
import { getModelServer, listSetUpServers, serverAgent, serverProblem, type ModelServer } from "../shared/local-model.js";
import { shortModelName } from "../shared/model-router.js";
import { modelWindow, modelWindows, rememberWindow, resolveSessionModelFor, usedWindow } from "../shared/models.js";
import type { Destination } from "./conversations.js";
import { compactAtPercent } from "./env.js";

/** With less than this share of the limit left after a summary, the next one comes after a few tool calls. */
const LITTLE_ROOM_SHARE = 1 / 3;

/** The model of a server is not the cloud's, whatever its id. */
const serverKey = (name: string): string => `local:${name}`;

function serverLimit({ compaction }: AgentProvider, server: ModelServer): number | undefined {
  const room = compaction.serverRoom(server);
  return compaction.limit({ ...room, window: usedWindow(serverKey(server.name), room.window) }, compactAtPercent());
}

/** The operator's window counts where the model's own is larger, or unknown. */
function cloudLimit({ compaction }: AgentProvider, window: number | undefined): number | undefined {
  const cap = compaction.windowCap();
  return compaction.limit({ window: cap === undefined ? window : Math.min(window ?? cap, cap) }, compactAtPercent());
}

/** The agent there said how many tokens it takes its model to hold. */
export function noteWindow({ server, model }: Destination, tokens: number): void {
  const id = server ? serverKey(server) : model;
  if (id) rememberWindow(id, tokens);
}

/** At how many tokens a conversation there is summarised. Undefined while only the agent knows. */
export function summaryLimit({ provider, server, model }: Destination): number | undefined {
  if (!server) return cloudLimit(provider, model ? usedWindow(model) : undefined);
  return serverProblem(server) ? undefined : serverLimit(provider, getModelServer(server));
}

/**
 * How full a conversation is, for the 📊 footer. 100% is where it is summarised, or the
 * end of the model's window when only the agent knows where. More than that is a
 * conversation that is summarised before its next request.
 */
export function contextUse(filled: number, to: Destination, window?: number): string {
  const limit = summaryLimit(to);
  const [end, what] = limit ? [limit, ""] : [window, " window"];
  if (!end) return `context ${fmtSize(filled)}`;
  return `context ${fmtSize(filled)} of ${fmtSize(end)}${what} (${Math.round((filled / end) * 100)}%)`;
}

/** What to change when that leaves too little room there. */
export function adviceFor({ provider, server, model }: Destination): string {
  const usable = server && !serverProblem(server) ? getModelServer(server) : undefined;
  return provider.compaction.advice({ server: usable, window: model && !server ? modelWindow(model) : undefined });
}

/** Does a conversation that still fills `after` tokens right after a summary fill up again at once? */
export function hasLittleRoom(limit: number, after: number): boolean {
  return limit - after < limit * LITTLE_ROOM_SHARE;
}

interface Report {
  summaries: string[];
  warnings: string[];
}

function warningsFor(who: string, to: Destination, server?: ModelServer): string[] {
  const limit = summaryLimit(to);
  const left = to.provider.compaction.leftAfter(server);
  if (limit === undefined || left === undefined || !hasLittleRoom(limit, left)) return [];
  return [
    `${who} summarises a conversation at ${fmtSize(limit)} tokens. That leaves little room to work: about ` +
      `${fmtSize(left)} are still in use after a summary, so long turns can fail. ${adviceFor(to)}`,
  ];
}

/** Per size of model, because an account has many models and few sizes. Without those too small for any conversation. */
function limitsBySize(provider: AgentProvider): [limit: number, sizes: string[]][] {
  const windows = Object.keys(modelWindows(provider)).flatMap((id) => usedWindow(id) ?? []);
  const sizesAt = new Map<number, string[]>();
  for (const window of [...new Set(windows)].sort((a, b) => a - b)) {
    const limit = cloudLimit(provider, window);
    if (limit) sizesAt.set(limit, [...new Set([...(sizesAt.get(limit) ?? []), fmtSize(window)])]);
  }
  return [...sizesAt];
}

function whenSummarised(provider: AgentProvider): string {
  const percent = compactAtPercent();
  if (percent === undefined) return "when it sees fit";

  const limits = limitsBySize(provider);
  if (limits.length > 0) {
    const parts = limits.map(([limit, sizes], index) => {
      const models = limits.length > 1 ? ` (${sizes.join(" and ")} models)` : "";
      return `${fmtSize(limit)}${index === 0 ? " tokens" : ""}${models}`;
    });
    return `at ${parts.join(", ")}`;
  }
  const limit = cloudLimit(provider, undefined);
  return limit === undefined ? `at ${percent}% of its model's window` : `at ${fmtSize(limit)} tokens, earlier with a model that takes less`;
}

/** The warning is about the model that new conversations get: a proxy can list small ones that nobody uses. */
function reportProvider(provider: AgentProvider): Report {
  const model = resolveSessionModelFor(provider, []);
  return {
    summaries: [`${provider.label} summarises a conversation ${whenSummarised(provider)}`],
    warnings: warningsFor(`${provider.label} with \`${shortModelName(model)}\``, { provider, model }),
  };
}

function reportServer(server: ModelServer): Report {
  const to = { provider: serverAgent(server.name), server: server.name };
  const who = `Model server ${server.name}`;
  const limit = summaryLimit(to);
  const when = limit === undefined ? `when ${to.provider.label} sees fit` : `at ${fmtSize(limit)} tokens`;
  return { summaries: [`${who} summarises a conversation ${when}`], warnings: warningsFor(who, to, server) };
}

/** For the boot log, once the model lists are there. */
export function compactionReport(): Report {
  const reports = [...setUpProviders().map(reportProvider), ...listSetUpServers().map(reportServer)];
  return { summaries: reports.flatMap(({ summaries }) => summaries), warnings: reports.flatMap(({ warnings }) => warnings) };
}
