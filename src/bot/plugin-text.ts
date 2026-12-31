// How the cards of /plugins show what a stranger wrote.

/** Signs that nobody sees, and that can turn a line around. Not the one that joins emoji. */
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const oneLine = (text: string): string => text.replace(INVISIBLE, "").replace(/\s+/g, " ");

/** As text: no link, no mention, no formatting. */
export const plain = (text: string): string => oneLine(text).replace(/[\\*_~`|>[\]()#@<:-]/g, (sign) => `\\${sign}`);

export const code = (text: string): string => `\`${oneLine(text).replace(/`/g, "ˋ")}\``;

/** The first few, and how many more there are. */
export function few(names: readonly string[], most = 5): string {
  const more = names.length - most;
  return names.slice(0, most).join(", ") + (more > 0 ? ` and ${more} more` : "");
}
