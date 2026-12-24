import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/memory/chunk.js";

describe("chunkText", () => {
  it("keeps a short note as one chunk", () => {
    expect(chunkText("x".repeat(50))).toEqual([{ text: "x".repeat(50), startLine: 1, endLine: 1 }]);
  });

  it("returns nothing for an empty file", () => {
    expect(chunkText("")).toEqual([]);
  });

  it("never emits a chunk that is only a tail of the one before it", () => {
    for (const size of [300, 1000, 1600, 1601, 5000, 20_000]) {
      const chunks = chunkText("x".repeat(size));
      expect(chunks.length).toBeLessThanOrEqual(Math.ceil(size / 1280) + 1);
      for (let i = 1; i < chunks.length; i++) {
        expect(chunks[i].text.length).toBeGreaterThan(320);
      }
    }
  });

  it("covers the whole file, with overlap between neighbours", () => {
    const text = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n");
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(text.startsWith(chunks[0].text)).toBe(true);
    expect(text.endsWith(chunks[chunks.length - 1].text)).toBe(true);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].startLine).toBeLessThanOrEqual(chunks[i - 1].endLine);
    }
    expect(chunks[chunks.length - 1].endLine).toBe(400);
  });

  it("prefers to break on a blank line", () => {
    const first = "a".repeat(1400);
    const chunks = chunkText(`${first}\n\n${"b".repeat(1400)}`);
    expect(chunks[0].text).toBe(`${first}\n\n`);
  });
});
