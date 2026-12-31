// Questions to GitHub's API, and what its answers mean to a person.

export const { TH_SETTING_REPOSITORY: repository = "" } = process.env;
const { TH_SETTING_TOKEN: token = "" } = process.env;
export const hasToken = token !== "";
const API = process.env.CI_WATCH_API ?? "https://api.github.com"; // tests have one of their own

export const FAILED = ["failure", "timed_out", "startup_failure"];
/** Of this repository, and not of somebody's copy that has a branch of the same name. */
export const isOwn = ({ head_repository: from, repository: own }) => from !== null && from?.full_name === own?.full_name;

/** What a person can do something about. Anything else is an error of this program. */
export class Problem extends Error {}
export class Missing extends Problem {}

/** `path`: below the repository. Empty: the repository itself. */
export async function ask(path) {
  const response = await fetch(`${API}/repos/${repository}${path && `/${path}`}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "ci-watch", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.ok) return response;
  const left = response.headers.get("x-ratelimit-remaining");
  if (response.status === 401) throw new Problem("GitHub does not accept the token. Give a new one in /plugins show ci-watch.");
  if (left === "0") throw new Problem(`GitHub answers no more questions for now${token ? "" : ". With a token in /plugins show ci-watch it takes many more"}.`);
  if (response.status === 403) throw new Problem(`The token may not read Actions of ${repository}. It needs the permission "Actions: read".`);
  if (response.status === 410) throw new Problem("GitHub does not have it any more.");
  if (response.status === 404) throw new Missing(`GitHub knows no such thing in ${repository}${token ? ", or the token may not see it" : ". A private repository needs a token"}.`);
  throw new Problem(`GitHub answered ${response.status}.`);
}
