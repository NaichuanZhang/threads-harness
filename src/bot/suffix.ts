// ---------------------------------------------------------------------------
// What the end of a message asks for
//
//   "what does this do? btw"   answered on the side, while the work goes on
//   "try it with sqlite. fork" goes on in a new thread
//
// The word counts only after punctuation or on a line of its own, so that a
// sentence can end with it. Pure.
// ---------------------------------------------------------------------------

export interface Suffixed {
  kind: "btw" | "fork";
  /** The message without it. */
  text: string;
}

/** `btw queue` is what people type who are used to queueing. A side question never waits. */
const SUFFIXES = [
  { kind: "btw", word: "btw(?:\\s+(?:queue|q))?" },
  { kind: "fork", word: "fork" },
] as const;

const PUNCTUATION = ".!?,;:…。！？，；：";

const patterns = SUFFIXES.map(({ kind, word }) => ({
  kind,
  pattern: new RegExp(`(?:(?<=[${PUNCTUATION}])|\\n)\\s*${word}\\.?\\s*$`, "i"),
}));

/** What only joined the word to the sentence. The end of a question stays. */
const JOINT = /[,;:，；：]$/;

/** Undefined for an ordinary message, and for one that has nothing else in it. */
export function parseSuffix(typed: string): Suffixed | undefined {
  for (const { kind, pattern } of patterns) {
    if (!pattern.test(typed)) continue;
    const text = typed.replace(pattern, "").trimEnd().replace(JOINT, "").trim();
    return /[^\s\p{P}]/u.test(text) ? { kind, text } : undefined;
  }
  return undefined;
}
