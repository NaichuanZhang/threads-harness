import { describe, expect, it } from "vitest";
import { viewerLinkNote } from "../../src/bot/browser-interactions.js";

const PUBLIC = "http://bot.example:3000";

describe("live view link note", () => {
  it("says when the link itself is local", () => {
    expect(viewerLinkNote("http://localhost:3000", "0.0.0.0")).toContain("BROWSER_VIEW_URL");
  });

  it("hints at BROWSER_VIEW_HOST when a public link points at a server that only listens locally", () => {
    for (const host of [undefined, "127.0.0.1", "localhost"]) {
      expect(viewerLinkNote(PUBLIC, host)).toContain("BROWSER_VIEW_HOST");
    }
  });

  it("says nothing when other machines can connect", () => {
    expect(viewerLinkNote(PUBLIC, "0.0.0.0")).toBe("");
    expect(viewerLinkNote(PUBLIC, "192.0.2.10")).toBe("");
  });
});
