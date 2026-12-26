// How notes and questions about them are matched.
//
// SQLite's full-text search splits text at spaces and punctuation. Chinese,
// Japanese and Korean are written without spaces between words, or with endings
// attached to them, so there a whole sentence would count as one word. Both the
// index and the query therefore take these scripts character by character.

const NO_SPACES = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]`;
const EACH_CHARACTER = new RegExp(NO_SPACES, "gu");
const RUNS = new RegExp(`${NO_SPACES}+|(?:(?!${NO_SPACES})[\\p{L}\\p{M}\\p{N}])+`, "gu");
const WORDS = /[\p{L}\p{M}\p{N}]+/gu;
/** The end of "what's", "don't" and "we've". */
const SHORTENED = /['’](?:s|t|re|ll|ve|d|m)(?!\p{L})/gu;

/** Words that nearly every note has. A question is not about them. */
const SMALL_WORDS = new Set(
  (
    "a about am an and any are as at be been but by can could did didn do does doesn don for from had has have he her him his how " +
    "i if in into is isn it its me my no not of on or our she should so some than that the their them then there these they this " +
    "those to us was we were what when where which who whom whose why will with would you your"
  ).split(" "),
);

/** One form for the wide and narrow variants of a character. */
const normalize = (text: string) => text.normalize("NFKC");

/** A text as the index gets it. */
export function searchableText(text: string): string {
  return normalize(text).replace(EACH_CHARACTER, " $& ");
}

/** Neighbouring characters, two by two: most words in these scripts have two or more. */
function pairs(run: string): string[] {
  const characters = [...run];
  if (characters.length === 1) return characters;
  return characters.slice(1).map((character, i) => `${characters[i]} ${character}`);
}

function termsOf(token: string): string[] {
  const words = (token.match(WORDS) ?? []).flatMap((word) => word.match(RUNS) ?? []);
  const spaced = words.filter((word) => !word.match(EACH_CHARACTER));
  const terms = words.flatMap((word) => (word.match(EACH_CHARACTER) ? pairs(word) : [word]));
  if (spaced.length < 2) return terms;
  // An address, a version or a path: best as a whole, and its longer parts.
  return [spaced.join(" "), ...terms.filter((term) => term.length > 1)];
}

/**
 * The FTS5 query for a question in anyone's own words. A note needs only one of
 * the words; those with more of them, and with rarer ones, rank higher. Undefined
 * when there is nothing to look for.
 */
export function matchQuery(question: string): string | undefined {
  const text = normalize(question).toLowerCase().replace(SHORTENED, "");
  const terms = text.split(/\s+/).flatMap(termsOf);
  const telling = terms.filter((term) => !SMALL_WORDS.has(term));
  // Quoted, because FTS5 has operators that are words. Terms hold no quotes themselves.
  const query = [...new Set(telling.length > 0 ? telling : terms)].map((term) => `"${term}"`).join(" OR ");
  return query || undefined;
}
