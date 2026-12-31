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

async function failed() {
  const query = new URLSearchParams({ per_page: "50", ...(branch ? { branch } : {}) });
  const { workflow_runs: runs } = await (await ask(`actions/runs?${query}`)).json();
  // What strangers send in from their copies is not looked at, and its titles are theirs.
  const done = runs.filter((run) => run.status === "completed" && isOwn(run));
  if (done.length === 0) return `${repository} has no finished builds${branch ? ` of the branch ${branch}. Is that its name?` : "."}`;
  const red = done.filter(({ conclusion }) => FAILED.includes(conclusion));
  if (red.length === 0) return `None of the last ${done.length} builds${branch ? ` of ${branch}` : ""} failed.`;
  // Red, and nothing newer of the same workflow and branch is green.
  const isOpen = (run) => !done.some((other) => other.workflow_id === run.workflow_id && other.head_branch === run.head_branch && other.conclusion === "success" && other.run_number > run.run_number);
  const open = red.filter(isOpen), over = red.filter((run) => !isOpen(run));
  const list = (title, some) => (some.length === 0 ? [] : [title, ...some.slice(0, SHOWN).map(lineOf), ...(some.length > SHOWN ? [`… and ${some.length - SHOWN} more`] : [])]);
  return [...list("Still failing:", open), ...list("Failed, and a later build of the same branch passed:", over)].join("\n");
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
