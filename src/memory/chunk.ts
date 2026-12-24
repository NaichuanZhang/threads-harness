// Splits a memory file into overlapping pieces for the full-text index.

const CHUNK_SIZE = 1600; // ~400 tokens
const OVERLAP = 320; // ~80 tokens

export interface Chunk {
  text: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

/**
 * Split `content` into chunks of at most CHUNK_SIZE characters, breaking on a
 * blank line when one falls in the second half. Neighbours share OVERLAP
 * characters so a sentence cut at a boundary is still whole in one of them.
 */
export function chunkText(content: string): Chunk[] {
  const chunks: Chunk[] = [];
  let pos = 0;
  let startLine = 1;

  while (pos < content.length) {
    const end = nextChunkEnd(content, pos);
    const text = content.slice(pos, end);
    chunks.push({ text, startLine, endLine: startLine + countNewlines(text) });

    // The last chunk ends the file. Stepping on by the overlap from here would
    // only index shorter and shorter tails of text that is already covered.
    if (end >= content.length) break;

    const next = end - OVERLAP;
    startLine += countNewlines(content.slice(pos, next));
    pos = next;
  }

  return chunks;
}

function nextChunkEnd(content: string, pos: number): number {
  const end = pos + CHUNK_SIZE;
  if (end >= content.length) return content.length;
  const blankLine = content.lastIndexOf("\n\n", end - 2);
  return blankLine > pos + CHUNK_SIZE / 2 ? blankLine + 2 : end;
}

function countNewlines(text: string): number {
  return text.split("\n").length - 1;
}
