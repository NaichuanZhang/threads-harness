// Reading model ids. Apart from models.ts, because the providers need it, and
// models.ts imports those.

const KNOWN_FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"] as const;

export interface ParsedModelId {
  family: string;
  /** [major, minor]; minor is 0 when the id carries none. */
  version: [number, number];
}

/**
 * Read the model family and version out of an id, whatever the provider
 * prefix: `anthropic.claude-opus-5-5`, `bedrock-claude-opus-5-1m`,
 * `claude-sonnet-4-20250514`, `claude-3-5-sonnet`, `claude-opus-5.5`. A
 * trailing `-1m` is a context-window suffix and 8 digits are a date; neither
 * is a version. Undefined when no known family appears in the id, and version
 * [0, 0] when the id names a family but no version.
 */
export function parseModelFamily(id: string): ParsedModelId | undefined {
  const s = id.toLowerCase();
  const fam = KNOWN_FAMILIES.join("|");

  const after = new RegExp(`(${fam})-(\\d{1,2})(?!\\d|m\\b)(?:[-.](\\d{1,2})(?!\\d|m\\b))?`).exec(s);
  if (after) {
    return { family: after[1], version: [Number(after[2]), after[3] ? Number(after[3]) : 0] };
  }
  const before = new RegExp(`claude-(\\d+)(?:[-.](\\d{1,2}))?-(${fam})`).exec(s);
  if (before) {
    return { family: before[3], version: [Number(before[1]), before[2] ? Number(before[2]) : 0] };
  }
  const bare = new RegExp(`(${fam})`).exec(s);
  return bare ? { family: bare[1], version: [0, 0] } : undefined;
}

/** The same for ids of one model that differ in their provider, date or size only. */
export function bareName(id: string): string {
  const parsed = parseModelFamily(id);
  return parsed && parsed.version[0] > 0 ? `${parsed.family}-${parsed.version.join("-")}` : id;
}
