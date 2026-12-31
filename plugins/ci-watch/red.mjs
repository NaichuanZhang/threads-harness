// Which workflows of the watched branch are red.
//
// One is red from a build that failed until a build with the same number or a later one is
// fine. Everything else changes nothing: a build that runs again shows no result for that
// time, one can be cancelled, and in a busy repository the red one is soon not among the
// latest any more. So GitHub is asked for the failed ones only, what is red is kept in a
// file, and for each of them GitHub is asked for a green one.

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
const RARE = ["timed_out", "startup_failure"], RARE_EVERY = 30 * MINUTE;
const GREEN_EVERY = hasToken ? 0 : 15 * MINUTE;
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

/** Of each workflow the newest one. */
const newestOf = (runs) =>
  runs.filter(isOwn).reduce((all, run) => (all.get(run.workflow_id)?.run_number >= run.run_number ? all : new Map([...all, [run.workflow_id, run]])), new Map());

async function failedBuilds(branch, event, withRare) {
  const kinds = ["failure", ...(withRare ? RARE : [])];
  const found = await Promise.all(kinds.map((status) => builds("actions/runs", { per_page: "100", branch, event, status })));
  return newestOf(found.flat());
}

/** Is a build with this number or a later one fine? */
async function isGreen({ workflow, branch, event, number }) {
  const [green] = await builds(`actions/workflows/${workflow}/runs`, { per_page: "1", branch, event, status: "success" });
  return green !== undefined && green.run_number >= number;
}

/** Does the branch still have it, and is it switched on? */
async function isRun({ workflow, branch, event, file, at }) {
  if (Date.now() - Date.parse(at) > FORGOTTEN[event]) return false;
  const { state } = await get(`actions/workflows/${workflow}`);
  if (state !== "active") return false;
  try {
    const files = await get(`contents/${path.posix.dirname(file)}?${new URLSearchParams({ ref: branch })}`);
    return !Array.isArray(files) || files.length >= 1000 || files.some((one) => one.path === file);
  } catch (err) {
    if (err instanceof Problem) return true; // a token may read builds and not the files
    throw err;
  }
}

/** What is asked about one entry, and what is left of it: undefined when it is over. */
async function lookedAt(entry) {
  const now = Date.now();
  let seen = entry;
  try {
    if (now - seen.greenAskedAt >= GREEN_EVERY) {
      if (await isGreen(seen)) return undefined;
      seen = { ...seen, greenAskedAt: now };
    }
    if (now - seen.runAskedAt >= HOUR) {
      if (!(await isRun(seen))) return undefined;
      seen = { ...seen, runAskedAt: now };
    }
  } catch (err) {
    if (err instanceof Missing) return undefined; // the workflow is not there any more
    throw err;
  }
  return seen;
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

export async function check(setting) {
  const state = known();
  try {
    const { branch } = await watchedBranch(setting, state);
    // A branch with a wrong name has no builds, and that would look as if all was fine.
    if (state.hasBuilds !== branch) {
      if (!(await anyBuild(branch))) throw new Problem(`${repository} has no builds of the branch ${branch}. Is that its name?`);
      state.hasBuilds = branch;
    }
    state.red = Object.fromEntries(Object.entries(state.red).filter(([, entry]) => entry.branch === branch));
    const withRare = Date.now() - (state.rareAt ?? 0) >= RARE_EVERY;
    for (const event of EVENTS) {
      for (const [workflow, run] of await failedBuilds(branch, event, withRare)) {
        const key = `${workflow} ${event} ${branch}`, entry = state.red[key];
        if (run.run_number <= Math.max(state.over[key] ?? 0, entry?.number ?? 0)) continue;
        // `first`: from which build on it has been red. After a green one that is another, and so something new.
        state.red[key] = { workflow, event, branch, first: run.run_number, since: Date.now(), runAskedAt: 0, ...entry, file: fileOf(run), build: run.id, number: run.run_number, at: run.updated_at, greenAskedAt: 0 };
      }
    }
    if (withRare) state.rareAt = Date.now();
    for (const [key, entry] of Object.entries(state.red)) {
      const left = await lookedAt(entry);
      if (left) state.red[key] = left;
      else {
        state.over[key] = entry.number;
        delete state.red[key];
      }
    }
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
