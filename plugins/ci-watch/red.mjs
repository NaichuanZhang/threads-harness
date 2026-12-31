// Which workflows of the watched branch are red.
//
// One is red from a build that failed until a build with the same number or a later one is
// fine. Everything else changes nothing: a build that runs again shows no result for that
// time, one can be cancelled, and in a busy repository the red one is soon not among the
// latest any more. So what is red is kept in a file, and only a green build takes it off.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ask, FAILED, isOwn, Missing, Problem, repository } from "./github.mjs";

/** Not pull requests: somebody is at work there. Not those started by hand: whoever did that looks at the result. */
const EVENTS = ["push", "schedule"];
const HOUR = 3_600_000, DAY = 24 * HOUR;
const FILE = path.join(process.env.TH_DATA ?? ".", "red.json");

const TEXT = `Builds are red on GitHub Actions. Only those listed here are yours, whatever else is red. Begin with why_failed and the number of the build, and do what the skill ci-watch:fix-a-build says. Once you have opened a pull request it is a person's turn: end with its link.`;

function known() {
  const saved = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  return saved.repository === repository ? saved : { repository, red: {} };
}

function save(state) {
  writeFileSync(`${FILE}.new`, JSON.stringify(state));
  renameSync(`${FILE}.new`, FILE);
}

const get = async (question) => (await ask(question)).json();
const search = (more) => new URLSearchParams({ per_page: "100", ...more });
/** "ci.yml" */
const fileOf = (run) => path.posix.basename(String(run.path ?? run.name).split("@")[0]);

/** Does this change what is known about the workflow? Newer or the same build, run again. */
function afterBuild(entry, run) {
  if (entry && run.run_number < entry.number) return entry;
  if (!FAILED.includes(run.conclusion)) return undefined;
  // An old one can be of a workflow that nobody runs any more.
  const isOld = Date.now() - Date.parse(run.updated_at) > DAY;
  return { since: Date.now(), askedAt: isOld ? 0 : Date.now(), ...entry, file: fileOf(run), build: run.id, number: run.run_number, at: String(run.updated_at).slice(0, 10) };
}

/** The newest build of each workflow that says something: it failed, or it is fine. */
function newestOf(runs) {
  const telling = runs.filter((run) => isOwn(run) && (run.conclusion === "success" || FAILED.includes(run.conclusion)));
  return telling.reduce((all, run) => (all.get(run.workflow_id)?.run_number >= run.run_number ? all : new Map([...all, [run.workflow_id, run]])), new Map());
}

/** It is not among the latest builds. Is it fine by now, or is there no such workflow any more? */
async function askAbout(entry, { workflow, branch, event }) {
  try {
    const { workflow_runs: [green] } = await get(`actions/workflows/${workflow}/runs?${search({ branch, event, status: "success", per_page: "1" })}`);
    if (green && green.run_number >= entry.number) return undefined;
    if (Date.now() - entry.askedAt < HOUR) return entry;
    const { state } = await get(`actions/workflows/${workflow}`);
    return state === "active" ? { ...entry, askedAt: Date.now() } : undefined;
  } catch (err) {
    if (err instanceof Missing) return undefined;
    throw err;
  }
}

export async function check(setting) {
  const state = known();
  const isRecent = Date.now() - (state.defaultAt ?? 0) < DAY;
  const usual = setting ? {} : isRecent ? { defaultBranch: state.defaultBranch, defaultAt: state.defaultAt } : { defaultBranch: (await get("")).default_branch, defaultAt: Date.now() };
  const branch = setting || usual.defaultBranch;

  let builds = 0;
  const red = {};
  for (const event of EVENTS) {
    const { workflow_runs: runs } = await get(`actions/runs?${search({ branch, event, status: "completed" })}`);
    builds += runs.length;
    const newest = newestOf(runs);
    const before = Object.values(state.red).filter((entry) => entry.branch === branch && entry.event === event);
    for (const workflow of new Set([...newest.keys(), ...before.map((entry) => entry.workflow)])) {
      const old = before.find((entry) => entry.workflow === workflow), run = newest.get(workflow);
      let entry = run ? afterBuild(old, run) : old;
      const isAnswered = run && run.run_number >= (entry?.number ?? 0) && Date.now() - (entry?.askedAt ?? 0) < HOUR;
      if (entry && !isAnswered) entry = await askAbout(entry, { workflow, branch, event });
      if (entry) red[`${workflow} ${event}`] = { ...entry, workflow, branch, event };
    }
  }
  if (builds === 0 && Object.keys(red).length === 0) throw new Problem(`${repository} has no finished builds of the branch ${branch}. Is that its name?`);
  save({ repository, ...usual, red });

  const name = repository.split("/")[1];
  const items = Object.values(red).sort((a, b) => a.since - b.since).map(({ file, event, build, at }) => ({
    id: `${name}/${file}@${branch}${event === "push" ? "" : ` (${event})`}`.slice(0, 100),
    text: `failed on ${at}, build ${build}`,
  }));
  return { text: TEXT, items: items.slice(0, 100), againAfter: "6h", tries: 2 };
}
