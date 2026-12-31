/**
 * Helpers for rendering the `/skills list` reply.
 *
 * Discord caps an embed description at 4096 characters. With enough installed
 * skills (or a few verbose descriptions) the naive "join every full description"
 * approach blows past that cap and the API rejects the whole reply with
 * `Invalid Form Body — embeds[0].description: BASE_TYPE_MAX_LENGTH`.
 *
 * Discord also caps the text of *all* embeds in one message at 6000 characters
 * combined, so chunking into several embeds of a single reply is not enough.
 *
 * These helpers keep each line short and chunk the result into pages. Each page
 * is one embed and must be sent as its own message.
 */

/** Discord's hard limit for a single embed description. */
export const EMBED_DESCRIPTION_LIMIT = 4096;

/** Safety margin so we never bump into the hard limit. */
export const EMBED_DESCRIPTION_BUDGET = 4000;

/** Most messages one `/skills list` may send (over 100 skills). */
export const MAX_SKILL_LIST_PAGES = 5;

/** Per-skill description truncation length in the list view. */
export const SKILL_DESCRIPTION_MAX = 120;

/** Minimal shape needed to render a skill list line. */
export interface SkillListEntry {
  name: string;
  description?: string;
  enabled: boolean;
  source: { type: string; commit?: string; changed?: boolean };
}

/** Collapse whitespace and truncate a skill description for the list view. */
export function truncateSkillDescription(
  description: string,
  max: number = SKILL_DESCRIPTION_MAX,
): string {
  const flat = description.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function sourceLabel({ type, commit, changed }: SkillListEntry["source"]): string {
  switch (type) {
    case "github":
      return ["GitHub", commit?.slice(0, 7), changed && "changed"].filter(Boolean).join(" ");
    case "upload":
      return "Upload";
    case "bundled":
      return "Built in";
    default:
      return "Local";
  }
}

/** Render one line of the skill list. */
export function formatSkillListLine(skill: SkillListEntry): string {
  const status = skill.enabled ? "On" : "Off";
  const src = sourceLabel(skill.source);
  const desc = skill.description
    ? truncateSkillDescription(skill.description)
    : "_no description_";
  return `**${skill.name}** — ${desc} [${status}] (${src})`;
}

function omissionNotice(count: number): string {
  return `…and ${count} more skill(s) not shown.`;
}

/**
 * Build the pages of the installed skill list, one embed description each.
 *
 * Every returned string is guaranteed to be under {@link EMBED_DESCRIPTION_LIMIT},
 * and at most `maxPages` strings are returned (the last one gets an
 * "…and N more" notice when skills had to be dropped). Send one page per
 * message: two pages together can exceed Discord's 6000-character total.
 */
export function buildSkillListPages(
  skills: SkillListEntry[],
  budget: number = EMBED_DESCRIPTION_BUDGET,
  maxPages: number = MAX_SKILL_LIST_PAGES,
): string[] {
  if (skills.length === 0) return [];

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;

  for (const skill of skills) {
    const line = formatSkillListLine(skill);
    // A single line should never exceed the budget on its own.
    const safe =
      line.length > budget ? `${line.slice(0, Math.max(0, budget - 1))}…` : line;
    const cost = current.length === 0 ? safe.length : safe.length + 1;

    if (current.length > 0 && currentLen + cost > budget) {
      chunks.push(current);
      current = [safe];
      currentLen = safe.length;
    } else {
      current.push(safe);
      currentLen += cost;
    }
  }
  if (current.length > 0) chunks.push(current);

  if (chunks.length <= maxPages) {
    return chunks.map((lines) => lines.join("\n"));
  }

  const kept = chunks.slice(0, maxPages);
  let omitted = chunks
    .slice(maxPages)
    .reduce((total, lines) => total + lines.length, 0);
  const last = kept[kept.length - 1]!;

  // Make room for the notice by dropping trailing lines if needed.
  while (
    last.length > 1 &&
    last.join("\n").length + 1 + omissionNotice(omitted).length > budget
  ) {
    last.pop();
    omitted += 1;
  }
  last.push(omissionNotice(omitted));

  return kept.map((lines) => lines.join("\n"));
}
