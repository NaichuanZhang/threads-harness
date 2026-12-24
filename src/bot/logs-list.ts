// Formats log rows for /logs. Pure.

import type { LogRow } from "../logging/queries.js";

/** An embed description holds 4096 characters. */
const MAX_LENGTH = 4000;
const MAX_LINE = 300;

/** Newest first; rows that do not fit are counted, not cut in half. */
export function formatLogs(rows: readonly LogRow[]): string {
  const lines: string[] = [];
  let length = 0;
  for (const row of rows) {
    const line = formatRow(row);
    if (length + line.length + 1 > MAX_LENGTH) {
      lines.push(`_…and ${rows.length - lines.length} more_`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join("\n");
}

function formatRow(row: LogRow): string {
  const mark = row.level === "error" ? "❌" : row.level === "warn" ? "⚠️" : "▫️";
  const cause = row.stack?.split("\n")[0].trim();
  const text = cause && !cause.includes(row.message) ? `${row.message}: ${cause}` : cause || row.message;
  const flat = text.replace(/\s+/g, " ").replace(/`/g, "'").trim();
  const short = flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE - 1)}…` : flat;
  return `${mark} <t:${Math.floor(row.createdAt / 1000)}:R> **${row.category}** \`${short}\``;
}
