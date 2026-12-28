// ---------------------------------------------------------------------------
// At how many tokens a conversation is summarised
//
// Each agent counts in its own way (`Compaction` in providers/types.ts), each model
// takes a different amount, and a model server has limits of its own. This puts them
// together, for everything that shows the limit or compares with it.
// ---------------------------------------------------------------------------

import type { CompactAt } from "../providers/compact-at.js";
import { hasLittleRoom, USUAL_MOST, USUAL_PERCENT, wantedTokens } from "../providers/compact-at.js";
import { setUpProviders } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import { fmtSize } from "../shared/format.js";
import { getModelServer, listSetUpServers, serverAgent, serverProblem, type ModelServer } from "../shared/local-model.js";
import { shortModelName } from "../shared/model-router.js";
import { modelWindow, modelWindows, rememberWindow, resolveSessionModelFor, usedWindow } from "../shared/models.js";
import type { Destination } from "./conversations.js";
import { compactAtPercent } from "./env.js";
import { compactAtNow } from "./tuning.js";

/** The model of a server is not the cloud's, whatever its id. */
const serverKey = (name: string): string => `local:${name}`;

/** The agent there said how many tokens it takes its model to hold. */
export function noteWindow({ server, model }: Destination, tokens: number): void {
  const id = server ? serverKey(server) : model;
  if (id) rememberWindow(id, tokens);
}

/** How many tokens a conversation there can fill at all, when somebody said so. */
function windowThere({ provider, server, model }: Destination): number | undefined {
  if (!server) return model ? usedWindow(model) : undefined;
  if (serverProblem(server)) return undefined;
  return usedWindow(serverKey(server), provider.compaction.serverRoom(getModelServer(server)).window);
}

const cloudLimit = ({ compaction }: AgentProvider, window: number | undefined, at: CompactAt): number | undefined =>
  compaction.limit(compaction.cloudRoom(window, at), at);

/** At how many tokens a conversation there is summarised. Undefined while only the agent knows. */
export function summaryLimit(to: Destination, at: CompactAt): number | undefined {
  const { provider: { compaction }, server } = to;
  const window = windowThere(to);
  if (!server) return cloudLimit(to.provider, window, at);
  return serverProblem(server) ? undefined : compaction.limit({ ...compaction.serverRoom(getModelServer(server)), window }, at);
}

const percentOf = (part: number, whole: number): string => `${Math.round((part / whole) * 100)}%`;

/**
 * How full a conversation is and when it is summarised, for the 📊 footer. Both are
 * shares of the model's window. `reported`: what the agent takes that to be.
 */
export function contextUse(filled: number, to: Destination, at: CompactAt, reported?: number): string {
  const window = windowThere(to) ?? reported;
  const limit = summaryLimit(to, at);
  const use = window ? ` of ${fmtSize(window)} (${percentOf(filled, window)})` : "";
  const when = limit ? ` · summarises at ${window ? percentOf(limit, window) : fmtSize(limit)}` : "";
  return `context ${fmtSize(filled)}${use}${when}`;
}

/** The limit while nobody knows how large the model is. Undefined when it is up to the agent. */
function shareInWords(at: CompactAt): string | undefined {
  if (at === "usual") return `${USUAL_PERCENT}% of the model's window, at most ${fmtSize(USUAL_MOST)} tokens`;
  const percent = at === "env" ? compactAtPercent() : at;
  return percent === undefined ? undefined : `${percent}% of the model's window`;
}

/** The limit there, for `/model show`. */
export function limitInWords(to: Destination, at: CompactAt): string {
  const window = windowThere(to);
  const limit = summaryLimit(to, at);
  if (limit === undefined) return shareInWords(at) ?? `when ${to.provider.label} sees fit`;
  return window ? `${percentOf(limit, window)} of ${fmtSize(window)} (${fmtSize(limit)} tokens)` : `${fmtSize(limit)} tokens`;
}

/** Why the limit there is not the share that was asked for. Undefined when it is. */
export function whyNotShare(to: Destination, at: CompactAt): string | undefined {
  const window = windowThere(to);
  const limit = summaryLimit(to, at);
  if (typeof at !== "number" || !window || limit === undefined) return undefined;
  const wanted = wantedTokens(window, at);
  if (limit > wanted) return `${at}% would be ${fmtSize(wanted)} tokens, too few to work with after a summary`;
  return limit < wanted ? `${at}% would leave too little room for a reply` : undefined;
}

/** A share there in tokens. Undefined while nobody knows how large the model is. */
export function shareInTokens(to: Destination, at: CompactAt): string | undefined {
  const limit = windowThere(to) ? summaryLimit(to, at) : undefined;
  return limit === undefined ? undefined : `${fmtSize(limit)} tokens`;
}

/** What to change when that leaves too little room there. */
export function adviceFor({ provider, server, model }: Destination, compactAt: CompactAt): string {
  const usable = server && !serverProblem(server) ? getModelServer(server) : undefined;
  return provider.compaction.advice({ server: usable, window: model && !server ? modelWindow(model) : undefined, compactAt });
}

interface Report {
  summaries: string[];
  warnings: string[];
}

function warningsFor(who: string, to: Destination, at: CompactAt, server?: ModelServer): string[] {
  const limit = summaryLimit(to, at);
  const left = to.provider.compaction.leftAfter(server);
  if (limit === undefined || left === undefined || !hasLittleRoom(limit, left)) return [];
  return [
    `${who} summarises a conversation at ${fmtSize(limit)} tokens. That leaves little room to work: about ` +
      `${fmtSize(left)} are still in use after a summary, so long turns can fail. ${adviceFor(to, at)}`,
  ];
}

/** Per size of model, because an account has many models and few sizes. Without those too small for any conversation. */
function limitsBySize(provider: AgentProvider, at: CompactAt): [limit: number, sizes: string[]][] {
  const windows = Object.values(modelWindows(provider));
  const sizesAt = new Map<number, string[]>();
  for (const window of [...new Set(windows)].sort((a, b) => a - b)) {
    const limit = cloudLimit(provider, window, at);
    if (limit) sizesAt.set(limit, [...new Set([...(sizesAt.get(limit) ?? []), fmtSize(window)])]);
  }
  return [...sizesAt];
}

function whenSummarised(provider: AgentProvider, at: CompactAt): string {
  const limit = cloudLimit(provider, undefined, at);
  if (limit === undefined) {
    const share = shareInWords(at);
    return share ? `at ${share}` : "when it sees fit";
  }
  const limits = limitsBySize(provider, at);
  if (limits.length === 0) return `at ${fmtSize(limit)} tokens, earlier with a model that takes less`;
  const parts = limits.map(([tokens, sizes], index) => {
    const models = limits.length > 1 ? ` (${sizes.join(" and ")} models)` : "";
    return `${fmtSize(tokens)}${index === 0 ? " tokens" : ""}${models}`;
  });
  return `at ${parts.join(", ")}`;
}

/** The warning is about the model that new conversations get: a proxy can list small ones that nobody uses. */
function reportProvider(provider: AgentProvider, at: CompactAt): Report {
  const model = resolveSessionModelFor(provider, []);
  return {
    summaries: [`${provider.label} summarises a conversation ${whenSummarised(provider, at)}`],
    warnings: warningsFor(`${provider.label} with \`${shortModelName(model)}\``, { provider, model }, at),
  };
}

function reportServer(server: ModelServer, at: CompactAt): Report {
  const to = { provider: serverAgent(server.name), server: server.name };
  const who = `Model server ${server.name}`;
  const limit = summaryLimit(to, at);
  const when = limit === undefined ? `when ${to.provider.label} sees fit` : `at ${fmtSize(limit)} tokens`;
  return { summaries: [`${who} summarises a conversation ${when}`], warnings: warningsFor(who, to, at, server) };
}

/** For the boot log, once the model lists are there. */
export function compactionReport(): Report {
  const at = compactAtNow();
  const reports = [
    ...setUpProviders().map((provider) => reportProvider(provider, at)),
    ...listSetUpServers().map((server) => reportServer(server, at)),
  ];
  return { summaries: reports.flatMap(({ summaries }) => summaries), warnings: reports.flatMap(({ warnings }) => warnings) };
}
