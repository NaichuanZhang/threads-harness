// Which workflows of the watched branch are red.
//
// One is red from a build that failed until a build with the same number or a later one is
// fine. Everything else changes nothing: a build that runs again shows no result for that
// time, one can be cancelled, and in a busy repository the red one is soon not among the
// latest any more. So GitHub is asked for the failed ones only, what is red is kept in a
// file, and it is over when there is a green one.
//
// Without a token GitHub takes 60 questions an hour, and the tools need some of them too.
// So then only the failed ones are asked for each time, and the rest four times an hour.

import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ask, hasToken, isOwn, Missing, Problem, repository } from "./github.mjs";

/**
 * Not pull requests: somebody is at work there. Not those started by hand: whoever did that
 * looks at the result. Not those that follow another workflow: each kind costs a question
 * every time, and without a token there are 60 an hour.
 */
const EVENTS = ["push", "schedule"];
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** How a build can fail besides "failure". It is rare, so it is looked for less often. */
const RARE = ["timed_out", "startup_failure"], RARE_EVERY = hasToken ? 30 * MINUTE : HOUR;
const GREEN_EVERY = hasToken ? 0 : 15 * MINUTE;
/** Workflows that are asked about one by one, each time GREEN_EVERY has passed. */
const ONE_BY_ONE = hasToken ? 50 : 1;
/** Without a newer build for so long, nobody runs it here any more, whatever GitHub says about it. Some are planned once a month. */
const FORGOTTEN = { push: 14 * DAY, schedule: 35 * DAY };
const FILE = path.join(process.env.TH_DATA ?? ".", "red.json");

const TEXT = `Builds are red on GitHub Actions. Only those listed here are yours, whatever else is red. Begin with why_failed and the number of the build, and do what the skill ci-watch:fix-a-build says. Once you have opened a pull request it is a person's turn: end with its link.`;

/** `red`: by workflow, event and branch. `over`: of those that were red, the number up to which builds do not count any more. */
function known() {
  try {
    const saved = JSON.parse(readFileSync(FILE, "utf8"));
    if (saved.repository === repository && saved.red && saved.over) return saved;
  } catch {
    // There is none yet, or it is broken. What is still red is found again.
  }
  return { repository, red: {}, over: {} };
}

function save(state) {
  writeFileSync(`${FILE}.new`, JSON.stringify(state));
  renameSync(`${FILE}.new`, FILE);
}

const get = async (question) => (await ask(question)).json();
const builds = async (where, more) => (await get(`${where}?${new URLSearchParams(more)}`)).workflow_runs;
/** ".github/workflows/ci.yml" */
const fileOf = (run) => String(run.path ?? run.name).split("@")[0];

const own = (runs) => runs.filter(isOwn);
/** The numbers of the builds, by workflow. */
const numbersOf = (runs) => runs.reduce((all, run) => new Map([...all, [run.workflow_id, [...(all.get(run.workflow_id) ?? []), run.run_number]]]), new Map());

async function failedBuilds(branch, event, withRare) {
  const kinds = ["failure", ...(withRare ? RARE : [])];
  const found = await Promise.all(kinds.map((status) => builds("actions/runs", { per_page: "100", branch, event, status })));
  return own(found.flat()).sort((a, b) => b.run_number - a.run_number);
}

/** Does the branch still have it, and is it switched on? */
async function isRun({ workflow, branch, event, file, at }) {
  if (Date.now() - Date.parse(at) > FORGOTTEN[event]) return false;
  const { state } = await get(`actions/workflows/${workflow}`);
  if (state !== "active") return false;
  const filesIn = async (folder) => {
    try {
      return await get(`contents/${folder}?${new URLSearchParams({ ref: branch })}`);
    } catch (err) {
      if (err instanceof Problem) return undefined;
      throw err;
    }
  };
  const files = await filesIn(path.posix.dirname(file));
  if (Array.isArray(files)) return files.length >= 1000 || files.some((one) => one.path === file);
  // A token may read builds and not the files. If it may read them, the whole folder is gone.
  return (await filesIn("")) === undefined;
}

/** What is left of an entry when this is the newest green build, 0 for none: undefined when it is over. */
function afterGreen(entry, green) {
  if (green < entry.first) return entry;
  if (green >= entry.number) return undefined;
  return { ...entry, first: entry.number, since: Date.now() }; // it was fine in between, so this is something new
}

/** Ask about one alone: is it green, and does anybody run it at all? */
async function lookedAt(entry) {
  const { workflow, branch, event } = entry;
  try {
    const [green] = await builds(`actions/workflows/${workflow}/runs`, { per_page: "1", branch, event, status: "success" });
    const left = afterGreen({ ...entry, askedAt: Date.now() }, green?.run_number ?? 0);
    if (!left || Date.now() - left.runAskedAt < HOUR) return left;
    return (await isRun(left)) ? { ...left, runAskedAt: Date.now() } : undefined;
  } catch (err) {
    if (err instanceof Missing) return undefined; // the workflow is not there any more
    throw err;
  }
}

async function watchedBranch(setting, state) {
  if (setting) return { branch: setting };
  if (Date.now() - (state.defaultAt ?? 0) < DAY) return { branch: state.defaultBranch };
  const { default_branch: branch } = await get("");
  Object.assign(state, { defaultBranch: branch, defaultAt: Date.now() });
  return { branch };
}

async function anyBuild(branch) {
  const found = await Promise.all(EVENTS.map((event) => builds("actions/runs", { per_page: "1", branch, event })));
  return found.some((runs) => runs.length > 0);
}

/** What is left of an entry, or that it is over: then the builds up to it do not count any more. */
function keep(state, key, left) {
  if (!left) state.over[key] = state.red[key].number;
  const { [key]: _, ...others } = state.red;
  state.red = left ? { ...others, [key]: left } : others;
}

/** Note what failed. Returns the numbers of the failed builds of each workflow, and whether any of them is new. */
async function learnFailed(state, branch, event, withRare) {
  const failed = await failedBuilds(branch, event, withRare), numbers = numbersOf(failed);
  let isNew = false;
  for (const run of failed) {
    const key = `${run.workflow_id} ${event} ${branch}`, entry = state.red[key], over = state.over[key] ?? 0;
    if (run.run_number <= Math.max(over, entry?.number ?? 0)) continue;
    // `first`: from which build on it is red, as far as is known. After a green one it is another, and so something new.
    const before = { workflow: run.workflow_id, event, branch, first: Math.min(...numbers.get(run.workflow_id).filter((number) => number > over)), since: Date.now(), runAskedAt: 0, askedAt: 0 };
    keep(state, key, { ...before, ...entry, file: fileOf(run), build: run.id, number: run.run_number, at: run.updated_at });
    isNew = true;
  }
  return { numbers, isNew };
}

/** One question for all that are red: which of them are among the newest green builds? */
async function learnGreen(state, branch, event, numbers) {
  const red = Object.entries(state.red).filter(([, entry]) => entry.event === event);
  if (red.length === 0) return;
  const green = numbersOf(own(await builds("actions/runs", { per_page: "100", branch, event, status: "success" })));
  for (const [key, entry] of red) {
    const newest = Math.max(...(green.get(entry.workflow) ?? [0]));
    const left = afterGreen(entry, newest);
    const failedSince = (numbers.get(entry.workflow) ?? []).filter((number) => number > newest);
    keep(state, key, left && left !== entry && failedSince.length > 0 ? { ...left, first: Math.min(...failedSince) } : left);
  }
}

/** The rest one by one: all that are new, and of the others the one that was asked about longest ago. */
async function learnAlone(state) {
  const all = Object.entries(state.red).sort(([, a], [, b]) => a.askedAt - b.askedAt);
  const isNew = ([, entry]) => entry.askedAt === 0;
  for (const [key, entry] of [...all.filter(isNew), ...all.filter((one) => !isNew(one)).slice(0, ONE_BY_ONE)]) keep(state, key, await lookedAt(entry));
}

export async function check(setting) {
  const state = known(), now = Date.now();
  try {
    const { branch } = await watchedBranch(setting, state);
    // A branch with a wrong name has no builds, and that would look as if all was fine.
    if (state.hasBuilds !== branch) {
      if (!(await anyBuild(branch))) throw new Problem(`${repository} has no builds of the branch ${branch}. Is that its name?`);
      state.hasBuilds = branch;
    }
    state.red = Object.fromEntries(Object.entries(state.red).filter(([, entry]) => entry.branch === branch));
    const withRare = now - (state.rareAt ?? 0) >= RARE_EVERY, withGreen = now - (state.greenAt ?? 0) >= GREEN_EVERY;
    let isAnyNew = false;
    for (const event of EVENTS) {
      const { numbers, isNew } = await learnFailed(state, branch, event, withRare);
      if (withGreen || isNew) await learnGreen(state, branch, event, numbers);
      isAnyNew ||= isNew;
    }
    if (withGreen || isAnyNew) await learnAlone(state);
    if (withRare) state.rareAt = now;
    if (withGreen) state.greenAt = now;
  } finally {
    save(state); // also what was learned before a question failed
  }
  const items = Object.values(state.red).sort((a, b) => a.since - b.since).slice(0, 100);
  return { text: TEXT, items: items.map((entry) => ({ id: idOf(entry), text: `failed on ${entry.at.slice(0, 10)}, build ${entry.build}` })), againAfter: "6h", tries: 2 };
}

/** "tools/ci.yml@main since #12". Never the same for two, also when it is too long. */
function idOf({ file, branch, event, first }) {
  const id = `${repository.split("/")[1]}/${path.posix.basename(file)}@${branch}${event === "push" ? "" : ` (${event})`} since #${first}`;
  return id.length <= 100 ? id : `${id.slice(0, 85)}… ${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}
