// The lines between --- and --- at the top of a SKILL.md. The part of YAML that skills use.

import type { SkillFrontmatter } from "./types.js";

/** A value can go on in indented lines below its key. Here it becomes one line, as agents get it. */
export function parseFrontmatter(content: string): { frontmatter: SkillFrontmatter; body: string } {
  const lines = content.split("\n");
  const end = lines[0]?.trim() === "---" ? lines.findIndex((line, at) => at > 0 && line.trim() === "---") : -1;
  if (end === -1) return { frontmatter: {} as SkillFrontmatter, body: content };

  const top = lines.slice(1, end);
  const isIndented = (line: string) => /^\s/.test(line) || line.trim() === "";
  const entries = top.flatMap((line, at) => {
    const [, key, first = ""] = isIndented(line) || line.startsWith("#") ? [] : (/^([^:]+):(.*)$/.exec(line.trimEnd()) ?? []);
    if (key === undefined) return [];
    const next = top.slice(at + 1).findIndex((other) => !isIndented(other));
    const below = top.slice(at + 1, next === -1 ? undefined : at + 1 + next).map((other) => other.trim());
    const isMarker = /^[>|][+-]?\d?[+-]?$/.test(first.trim()); // the text begins on the next line
    return [[key.trim(), unquoted([isMarker ? "" : first.trim(), ...below].filter(Boolean).join(" "))] as const];
  });
  return { frontmatter: Object.fromEntries(entries) as SkillFrontmatter, body: lines.slice(end + 1).join("\n") };
}

const unquoted = (value: string): string => (value.length > 1 && /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value);
