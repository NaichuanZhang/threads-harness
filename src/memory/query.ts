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

/** What a question in anyone's own words is about. */
function searchTerms(question: string): string[] {
  const text = normalize(question).toLowerCase().replace(SHORTENED, "");
  const terms = text.split(/\s+/).flatMap(termsOf);
  const telling = terms.filter((term) => !SMALL_WORDS.has(term));
  return [...new Set(telling.length > 0 ? telling : terms)];
}

/**
 * The FTS5 query for a question. A note needs only one of the words; those with
 * more of them, and with rarer ones, rank higher. Undefined when there is nothing
 * to look for.
 */
export function matchQuery(question: string): string | undefined {
  // Quoted, because FTS5 has operators that are words. Terms hold no quotes themselves.
  return searchTerms(question).map((term) => `"${term}"`).join(" OR ") || undefined;
}

/** Letters without case and accents, as the index sees them, each in its old place. */
function plainLetters(text: string): string {
  return [...text]
    .map((letter) => {
      const plain = letter.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
      return plain.length === letter.length ? plain : letter;
    })
    .join("");
}

/** Where a term is in a text, or -1. The search evens out endings, so the start of a word is enough. */
function positionOf(term: string, text: string): number {
  const written = term.match(EACH_CHARACTER) ? term.replaceAll(" ", "") : term;
  const whole = text.indexOf(written);
  return whole >= 0 || written.length < 5 ? whole : text.indexOf(written.slice(0, Math.max(4, written.length - 3)));
}

/** The part of a text that a question is about, in one line. */
export function excerpt(text: string, question: string, length = 240): string {
  const line = text.normalize("NFC").replace(/\s+/g, " ").trim();
  if (line.length <= length) return line;
  const letters = plainLetters(line);
  const found = searchTerms(question).map((term) => positionOf(plainLetters(term), letters)).filter((at) => at >= 0);
  const start = Math.max(0, Math.min((found[0] ?? 0) - Math.floor(length / 4), line.length - length));
  // Not half of a character that takes two.
  const part = line.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return `${start > 0 ? "…" : ""}${part}${start + length < line.length ? "…" : ""}`;
}
