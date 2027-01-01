// Before a model or an effort is changed, one small question to exactly that: the same
// agent, connection, model and effort that a conversation would get, and the thinking of a
// model server. Only an OK counts. Otherwise a wrong name or a level that the server refuses
// shows in the middle of somebody's work, or at night in a scheduled job.
//
// The question says nothing of the conversation, and leaves no record. What has said OK
// lately is not asked again, unless a conversation had an error with it since. That a
// conversation goes well is no proof: another model can have stood in, the reply can be an
// error in words, and an effort can have changed while it ran.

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
/** But not for one that is switched off: once it still has no connection after so long. */
const NO_CONNECTION_MS = 20_000;
/** What has worked may stop working, but hardly within so long. */
const REMEMBERED_MS = 60 * 60_000;
const MAX_REASON_CHARS = 500;
const MAX_REPLY_CHARS = 200;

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

/** What has said OK, and when. */
const worked = new Map<string, number>();
const running = new Map<string, Promise<Failure | undefined>>();

type Ready = Omit<Candidate, "server"> & { local?: ModelServer };

const modelKey = ({ provider, local, model }: Ready): string => JSON.stringify([provider.id, local ?? null, model ?? null]);
const keyOf = (ready: Ready): string => `${modelKey(ready)} ${ready.effort ?? ""}`;

/** A conversation had an error with this model, so that it has worked before is no proof any more, with any effort. */
export function noteFailing(used: Omit<Ready, "effort">): void {
  for (const key of worked.keys()) if (key.startsWith(`${modelKey(used)} `)) worked.delete(key);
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
  // One that cannot be used is the same as itself, and as nothing else.
  if ([one, other].some(({ server }) => server && serverProblem(server))) return one.server === other.server;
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

  const clean = (said: string) => (ready.local ? hideAddress(said, ready.local) : said);
  const failure = (reason: string, passes: boolean): Failure => {
    const name = server && ready.local ? serverLabel({ name: server, model: ready.local.model }) : modelLabel(model ?? "");
    return { label: `**${name}**${ready.effort ? ` with ${ready.effort} effort` : ""}`, reason: reason.slice(0, MAX_REASON_CHARS), canPass: passes };
  };
  const mine = running.get(key) ?? ask(ready, patienceMs).then(
    (reply): Failure | undefined => {
      if (IS_OK.test(reply)) return void worked.set(key, Date.now());
      // Cleaned before it is cut, or half a key would stay.
      const said = clean(reply.trim()).slice(0, MAX_REPLY_CHARS);
      return failure(said ? `It was asked for an OK and answered: “${said}”` : "It was asked for an OK, and answered nothing.", false);
    },
    (err: unknown) => {
      const reason = clean(err instanceof Error ? err.message : String(err));
      return failure(reason, canPass(reason));
    },
  ).finally(() => running.delete(key));
  running.set(key, mine);
  return mine;
}

const PASSING_STATUS = /\b(?:408|409|429|50[0234]|52\d)\b/;
/** An overload, a limit that ends, no connection, or an agent that was stopped. */
const PASSING_WORDS = [
  /overloaded|at capacity|high demand|temporar|rate.?limit|usage limit|try again (?:later|at|in)\b/i,
  /no answer within|timed? ?out|no connection|connection ?(?:error|failed|refused|reset|closed|lost)|\bE(?:CONN\w+|AI_AGAIN|NOTFOUND|TIMEDOUT)\b/i,
  /exited with code 143|SIGTERM/,
];

/** Does this go away by itself? The agents say it in words only. A status that is named decides, or any number in the words would. */
export function canPass(reason: string): boolean {
  const status = /API Error: (\d{3})\b/.exec(reason)?.[1];
  return status ? PASSING_STATUS.test(status) : PASSING_STATUS.test(reason) || PASSING_WORDS.some((words) => words.test(reason));
}

/** One message to an agent without tools, notes or a record. Returns what it says, and throws with the reason when it does not. */
async function ask({ provider, local, model, effort }: Ready, patience = local ? SERVER_PATIENCE_MS : PATIENCE_MS): Promise<string> {
  const abort = new AbortController();
  let lastProblem = "";
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`There was no answer within ${patience / 1000} seconds.${lastProblem && ` The last problem: ${lastProblem}`}`)), patience);
  });
  let unreachableSince: number | undefined;
  // By what the agent reports, which goes on trying. A timer would also stop one that got through meanwhile and loads the model.
  const noteRetry = (problem: string, isUnreachable = false) => {
    lastProblem = problem;
    unreachableSince = isUnreachable ? (unreachableSince ?? Date.now()) : undefined;
    const seconds = unreachableSince === undefined ? 0 : (Date.now() - unreachableSince) / 1000;
    if (seconds * 1000 >= Math.min(NO_CONNECTION_MS, patience / 3)) throw new Error(`There was no connection for ${Math.round(seconds)} seconds.`);
  };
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
      if (event.type === "retrying") noteRetry(event.problem, event.isUnreachable);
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
