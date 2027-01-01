// Before a model or an effort is changed, one small question to exactly that: the same
// agent, connection, model and effort that a conversation would get, and the thinking of a
// model server. Only an OK counts. Otherwise a wrong name or a level that the server refuses
// shows in the middle of somebody's work, or at night in a scheduled job.
//
// The question says nothing of the conversation, and leaves no record. What has answered
// lately, here or in a conversation, is not asked again.

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { AgentProvider } from "../providers/types.js";
import { getModelServer, hideAddress, serverProblem, type ModelServer } from "../shared/local-model.js";
import { modelLabel, serverLabel } from "../shared/model-label.js";
import { getRouterModels } from "../shared/model-router.js";
import { modelWindows } from "../shared/models.js";
import { effortHere } from "./agent-setup.js";
import { destinationOf, routerDecides, type PlannedAgent } from "./destination.js";
import type { Effort } from "./tuning.js";

const INSTRUCTIONS = "This is only a test of whether you can be reached. Use no tool.";
export const TRIAL_QUESTION = "Reply with the single word OK.";
const IS_OK = /\bok(?:ay)?\b/i;
/** Long enough for a slow start of the agent and some thinking. */
const PATIENCE_MS = 60_000;
/** A server of one's own may have to load the model first. */
const SERVER_PATIENCE_MS = 3 * 60_000;
/** What has worked may stop working, but hardly within so long. */
const REMEMBERED_MS = 60 * 60_000;
const MAX_REASON_CHARS = 500;

export interface Candidate {
  provider: AgentProvider;
  /** A model server instead of the provider's own connection. */
  server?: string;
  model?: string;
  effort?: Effort;
}

export interface Failure {
  /** The model, for people. */
  label: string;
  reason: string;
  /** It may work later: nobody answered in time, or the other side is overloaded. */
  canPass: boolean;
}

/** What has answered, and when. */
const worked = new Map<string, number>();
const running = new Map<string, Promise<Failure | undefined>>();

type Ready = Omit<Candidate, "server"> & { local?: ModelServer };

const keyOf = ({ provider, local, model, effort }: Ready): string => JSON.stringify([provider.id, local ?? null, model ?? null, effort ?? null]);

/** A conversation got an answer with this, so nobody has to ask whether it works. */
export function noteWorking(used: Ready, now = Date.now()): void {
  worked.set(keyOf(used), now);
}

/** For tests. */
export function forgetWorking(): void {
  worked.clear();
}

/** Everything that could answer the next message there. With the router, each model that it picks from. */
export function candidatesFor(planned: PlannedAgent, effort: string | undefined): Candidate[] {
  const { provider, server } = planned;
  const level = effort as Effort | undefined;
  if (!routerDecides(planned)) return [{ provider, ...(server ? { server } : {}), model: destinationOf(planned).model, effort: level }];
  return routerCandidates(provider, effort);
}

export function routerCandidates(provider: AgentProvider, effort: string | undefined): Candidate[] {
  const { common, coding } = getRouterModels();
  return [...new Set([common, coding])].map((model) => ({ provider, model, effort: effort as Effort | undefined }));
}

/** Everything that decides whether it works, in one word. Two with the same need only one test. */
function prepared({ provider, server, model, effort }: Candidate): Ready {
  const local = server ? getModelServer(server) : undefined;
  return { provider, local, model: local?.model ?? model, effort: effortHere({ provider, local }, effort) };
}

export const isSameCandidate = (one: Candidate, other: Candidate): boolean => {
  if ([one, other].some(({ server }) => server && serverProblem(server))) return false;
  return keyOf(prepared(one)) === keyOf(prepared(other));
};

/** The first that does not answer, with the reason. Undefined: all do. `patienceMs` is for tests. */
export async function firstFailure(candidates: readonly Candidate[], patienceMs?: number): Promise<Failure | undefined> {
  const results = await Promise.all(candidates.map((one) => tryOut(one, patienceMs)));
  return results.find((failure) => failure !== undefined);
}

function tryOut(candidate: Candidate, patienceMs?: number): Promise<Failure | undefined> {
  const { server, model } = candidate;
  const problem = server && serverProblem(server);
  if (problem) return Promise.resolve({ label: `\`${server}\``, reason: problem, canPass: false });
  const ready = prepared(candidate);
  const key = keyOf(ready);
  if (Date.now() - (worked.get(key) ?? -Infinity) < REMEMBERED_MS) return Promise.resolve(undefined);

  const mine = running.get(key) ?? ask(ready, patienceMs).then(
    (reply): Failure | undefined => {
      if (IS_OK.test(reply)) return void noteWorking(ready);
      return failure(ready, server, reply.trim() ? `It was asked for an OK and answered: “${reply.trim().slice(0, 200)}”` : "It was asked for an OK, and answered nothing.", false);
    },
    (err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err);
      return failure(ready, server, reason, canPass(reason));
    },
  ).finally(() => running.delete(key));
  running.set(key, mine);
  return mine;

  function failure({ local, effort }: Ready, name: string | undefined, said: string, passes: boolean): Failure {
    const reason = (local ? hideAddress(said, local) : said).slice(0, MAX_REASON_CHARS);
    const label = name && local ? serverLabel({ name, model: local.model }) : modelLabel(model ?? "");
    return { label: `**${label}**${effort ? ` with ${effort} effort` : ""}`, reason, canPass: passes };
  }
}

/** Does this go away by itself? The agents say it in words only. */
export function canPass(reason: string): boolean {
  return /\b(?:408|409|429|5\d\d)\b|overloaded|rate.?limit|no answer within|timed? ?out|connection (?:error|refused|reset|closed)|\bE(?:CONN\w+|AI_AGAIN|NOTFOUND|TIMEDOUT)\b/i.test(reason);
}

/** One message to an agent without tools, notes or a record. Returns what it says, and throws with the reason when it does not. */
async function ask({ provider, local, model, effort }: Ready, patience = local ? SERVER_PATIENCE_MS : PATIENCE_MS): Promise<string> {
  const abort = new AbortController();
  let lastProblem = "";
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`There was no answer within ${patience / 1000} seconds.${lastProblem && ` The last problem: ${lastProblem}`}`)), patience);
  });
  const answer = async (): Promise<string> => {
    const session = provider.start({
      messages: (async function* () {
        yield { id: randomUUID(), text: TRIAL_QUESTION };
        // An agent takes the end of the messages for the end of the conversation.
        await new Promise((resolve) => abort.signal.addEventListener("abort", resolve, { once: true }));
      })(),
      isTrial: true, cwd: tmpdir(), workspace: tmpdir(), abort, model: model ?? "", instructions: INSTRUCTIONS, tools: {},
      tuning: { effort }, local, ...(local ? {} : { modelWindows: modelWindows(provider) }),
    });
    let said = "";
    for await (const event of session) {
      if (event.type === "text" && !event.isError) said += event.text;
      if (event.type === "key-refused") throw new Error(event.problem);
      if (event.type === "retrying") lastProblem = event.problem;
      if (event.type !== "turn-end") continue;
      if (event.error) throw new Error(event.error);
      return said;
    }
    throw new Error(`${provider.label} ended without an answer.`);
  };
  try {
    return await Promise.race([answer(), tooLate]);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}
