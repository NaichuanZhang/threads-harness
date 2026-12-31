// Asks GitHub about the builds of one repository. `failed` lists them, `why` explains one.
// `check` runs by itself every few minutes and says which are red, see red.mjs.
// Needs nothing but Node. Its settings come from the bot, see docs/plugins.md.

import { ask, FAILED, isOwn, Problem, repository } from "./github.mjs";
import { check } from "./red.mjs";

const { TH_SETTING_BRANCH: branch = "", TH_SETTING_TOKEN: token = "" } = process.env;
const LOG_CHARS = 5000;
const SHOWN = 10;

const lineOf = ({ id, name, head_branch, event, display_title, updated_at, html_url }) =>
  `${id}: ${name} on ${head_branch} (${event}), "${String(display_title).slice(0, 100)}", ${updated_at}, ${html_url}`;

const LATELY_MS = 14 * 86_400_000;

async function builds(status, more = {}) {
  const query = new URLSearchParams({ per_page: "100", ...(branch ? { branch } : {}), ...(status ? { status } : {}), ...more });
  // What strangers send in from their copies is not looked at, and its titles are theirs.
  return (await (await ask(`actions/runs?${query}`)).json()).workflow_runs.filter(isOwn);
}

/** Is there a green build of the same workflow and branch, newer than this one or the same run again? */
async function isFineAgain(run, green) {
  const isIt = (other) => other.workflow_id === run.workflow_id && other.head_branch === run.head_branch && other.run_number >= run.run_number;
  if (green.some(isIt)) return true;
  if (!token) return false; // there are 60 questions an hour, and this could be ten of them
  const query = new URLSearchParams({ per_page: "1", branch: run.head_branch, status: "success" });
  const { workflow_runs: newest } = await (await ask(`actions/workflows/${run.workflow_id}/runs?${query}`)).json();
  return newest.some(isIt);
}

async function failed() {
  const [red, green] = await Promise.all([builds("failure"), builds("success")]);
  if (red.length + green.length === 0) return `${repository} has no finished builds${branch ? ` of the branch ${branch}. Is that its name?` : "."}`;
  const recent = red.filter((run) => Date.now() - Date.parse(run.updated_at) < LATELY_MS);
  // Of each workflow and branch the newest one. The others say nothing more.
  const newest = recent.filter((run) => !recent.some((other) => other.workflow_id === run.workflow_id && other.head_branch === run.head_branch && other.run_number > run.run_number));
  if (newest.length === 0) return `No build${branch ? ` of ${branch}` : ""} has failed in the last two weeks.`;
  const shown = newest.slice(0, SHOWN);
  const fine = await Promise.all(shown.map((run) => isFineAgain(run, green)));
  const list = (title, some) => (some.length === 0 ? [] : [title, ...some.map(lineOf)]);
  return [
    ...list("Still failing:", shown.filter((_, n) => !fine[n])),
    ...list("Failed, and a later build of the same branch passed:", shown.filter((_, n) => fine[n])),
    ...(newest.length > SHOWN ? [`… and ${newest.length - SHOWN} more workflows and branches`] : []),
  ].join("\n");
}

async function logOf(job) {
  if (!token) return "(no log: that needs a token)";
  let text;
  try {
    text = await (await ask(`actions/jobs/${job.id}/logs`)).text();
  } catch (err) {
    if (err instanceof Problem) return `(no log: ${err.message})`; // what else is known still helps
    throw err;
  }
  // Without the time in front of each line, and without colors.
  const clean = text.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "").replace(/\u001b\[[\d;]*m/g, "").trim();
  return clean.length > LOG_CHARS ? `…\n${clean.slice(-LOG_CHARS)}` : clean;
}

async function why(build) {
  if (!/^\d+$/.test(build)) throw new Problem("The id of a build is a number. failed_builds has them.");
  const { jobs } = await (await ask(`actions/runs/${build}/jobs?per_page=100`)).json();
  const red = jobs.filter(({ conclusion }) => FAILED.includes(conclusion));
  if (jobs.length === 0) return `This build ended before any job started. That is usually a mistake in the workflow file: https://github.com/${repository}/actions/runs/${build} says which.`;
  if (red.length === 0) return "No job of this build failed.";
  const parts = await Promise.all(red.slice(0, 3).map(async (job) => {
    const steps = (job.steps ?? []).filter(({ conclusion }) => conclusion === "failure").map(({ name }) => name);
    return `Job "${job.name}" failed${steps.length > 0 ? ` at: ${steps.join(", ")}` : ""}\n${job.html_url}\nEnd of its log:\n${await logOf(job)}`;
  }));
  return [...parts, ...(red.length > 3 ? [`… and ${red.length - 3} more jobs`] : [])].join("\n\n");
}

let input = "";
for await (const part of process.stdin) input += part;
try {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Problem(`The repository has to look like owner/name, not "${repository}".`);
  const what = { failed, why: () => why(String(JSON.parse(input || "{}").build ?? "")), check: async () => JSON.stringify(await check(branch)) };
  console.log(await what[process.argv[2]]());
} catch (err) {
  console.error(err instanceof Problem ? err.message : `Could not ask GitHub: ${err.cause?.message ?? err.message}`);
  process.exitCode = 1;
}
