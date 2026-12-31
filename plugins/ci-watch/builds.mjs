// Asks GitHub about the builds of one repository. `failed` lists them, `why` explains one.
// Needs nothing but Node. Its settings come from the bot, see docs/plugins.md.

const { TH_SETTING_REPOSITORY: repository = "", TH_SETTING_BRANCH: branch = "", TH_SETTING_TOKEN: token = "" } = process.env;
const API = process.env.CI_WATCH_API ?? "https://api.github.com"; // tests have one of their own
const LOG_CHARS = 5000;
const SHOWN = 10;

/** What a person can do something about. Anything else is an error of this program. */
class Problem extends Error {}

async function ask(path) {
  const response = await fetch(`${API}/repos/${repository}/${path}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "ci-watch", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.ok) return response;
  const left = response.headers.get("x-ratelimit-remaining");
  if (response.status === 401) throw new Problem("GitHub does not accept the token. Give a new one in /plugins show ci-watch.");
  if (left === "0") throw new Problem(`GitHub answers no more questions for now${token ? "" : ". With a token in /plugins show ci-watch it takes many more"}.`);
  if (response.status === 403) throw new Problem(`The token may not read Actions of ${repository}. It needs the permission "Actions: read".`);
  if (response.status === 410) throw new Problem("GitHub does not have it any more.");
  if (response.status === 404) throw new Problem(`GitHub knows no such thing in ${repository}${token ? ", or the token may not see it" : ". A private repository needs a token"}.`);
  throw new Problem(`GitHub answered ${response.status}.`);
}

const lineOf = ({ id, name, head_branch, event, display_title, updated_at, html_url }) =>
  `${id}: ${name} on ${head_branch} (${event}), "${String(display_title).slice(0, 100)}", ${updated_at}, ${html_url}`;

async function failed() {
  const query = new URLSearchParams({ per_page: "50", ...(branch ? { branch } : {}) });
  const { workflow_runs: runs } = await (await ask(`actions/runs?${query}`)).json();
  const done = runs.filter(({ status }) => status === "completed");
  if (done.length === 0) return `${repository} has no finished builds${branch ? ` of the branch ${branch}. Is that its name?` : "."}`;
  const red = done.filter(({ conclusion }) => ["failure", "timed_out", "startup_failure"].includes(conclusion));
  if (red.length === 0) return `None of the last ${done.length} builds${branch ? ` of ${branch}` : ""} failed.`;
  // Red, and nothing newer of the same workflow and branch is green. A fork can have a branch of the same name.
  const placeOf = ({ head_repository, head_branch }) => `${head_repository?.full_name}:${head_branch}`;
  const isOpen = (run) => !done.some((other) => other.workflow_id === run.workflow_id && placeOf(other) === placeOf(run) && other.conclusion === "success" && other.run_number > run.run_number);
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
  const red = jobs.filter(({ conclusion }) => ["failure", "timed_out", "startup_failure"].includes(conclusion));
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
  console.log(await (process.argv[2] === "why" ? why(String(JSON.parse(input || "{}").build ?? "")) : failed()));
} catch (err) {
  console.error(err instanceof Problem ? err.message : `Could not ask GitHub: ${err.cause?.message ?? err.message}`);
  process.exitCode = 1;
}
