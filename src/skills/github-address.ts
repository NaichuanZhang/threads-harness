// ---------------------------------------------------------------------------
// What an address on GitHub leads to
// ---------------------------------------------------------------------------

export interface GitHubAddress {
  owner: string;
  repo: string;
  /**
   * A branch, a tag or a commit, and then a folder. Where one ends and the other begins only
   * the repository knows: `feature/x/skills` can be a branch of that name. Empty: the root of
   * the default branch.
   */
  rest: string[];
  /** When it is known already, `refs/heads/…` for example. Then `rest` is the folder alone. */
  ref?: string;
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const FORM = "An address looks like https://github.com/owner/name or https://github.com/owner/name/tree/main/folder";

/** Of `…/blob/…/SKILL.md` it is the folder with that file. `file`: the one that is looked for. */
export function parseGitHubAddress(url: string, file = "SKILL.md"): GitHubAddress {
  const wrong = (why: string) => new Error(`${why}. ${FORM}`);
  const parsed = URL.canParse(url.trim()) ? new URL(url.trim()) : undefined;
  if (!parsed) throw wrong("This is not an address");
  const isRaw = parsed.hostname === "raw.githubusercontent.com";
  if (parsed.protocol !== "https:" || (!isRaw && !["github.com", "www.github.com"].includes(parsed.hostname))) throw wrong("Only addresses of github.com work");

  const [owner = "", repoWithSuffix = "", ...more] = parsed.pathname.split("/").filter(Boolean).map((part) => decoded(part) ?? "..");
  const repo = repoWithSuffix.replace(/\.git$/, "");
  if (!OWNER.test(owner) || !REPO.test(repo)) throw wrong("The owner or the repository is missing");
  const [kind, ...named] = isRaw ? ["blob", ...more] : more;
  if (kind === undefined) return { owner, repo, rest: [] };

  // Anybody can open one, so it says nothing about who made it.
  if (kind === "pull" || (named[0] === "refs" && named[1] === "pull")) throw new Error("A pull request can be from anybody. Give the address of a branch of the repository");
  const rest = named[0] === "refs" && ["heads", "tags"].includes(named[1] ?? "") ? named.slice(2) : named;
  if (!["tree", "blob", "raw", "commit"].includes(kind) || rest.length === 0 || rest.some(isUnsafe)) throw wrong("This does not lead to a repository or a folder in it");
  if (kind !== "blob" && kind !== "raw") return { owner, repo, rest };
  if (rest.length < 2 || rest.at(-1) !== file) throw wrong(`A file has to be a ${file}`);
  return { owner, repo, rest: rest.slice(0, -1) };
}

function decoded(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

/** A decoded part can have a slash in it, and lead anywhere. */
const isUnsafe = (part: string): boolean => part === "." || part === ".." || /[/\\\p{Cc}]/u.test(part);
