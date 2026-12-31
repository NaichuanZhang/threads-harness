// How the cards of /plugins show what a stranger wrote.

/** As text: no link, no mention, no formatting. */
export const plain = (text: string): string => text.replace(/\s+/g, " ").replace(/[\\*_~`|>[\]()#@<:-]/g, (sign) => `\\${sign}`);

export const code = (text: string): string => `\`${text.replace(/`/g, "ˋ").replace(/\s+/g, " ")}\``;

/** The first few, and how many more there are. */
export function few(names: readonly string[], most = 5): string {
  const more = names.length - most;
  return names.slice(0, most).join(", ") + (more > 0 ? ` and ${more} more` : "");
}
