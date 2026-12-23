import { describe, expect, it } from "vitest";
import {
  formatForwardedBlock,
  formatSnapshot,
  forwardedAttachments,
  forwardedTitleText,
  snapshotsFromMessage,
} from "../../src/bot/forwarded.js";

describe("forwarded messages", () => {
  it("renders text content with header and footer", () => {
    const out = formatSnapshot({ content: "hello world", createdTimestamp: Date.UTC(2026, 11, 21) }, { channelLabel: "#general" });
    expect(out).toContain("[Forwarded message — originally sent 2026-12-21T00:00:00.000Z, from #general]");
    expect(out).toContain("hello world");
    expect(out.endsWith("[End forwarded message]")).toBe(true);
  });

  it("renders embed-only snapshots", () => {
    const out = formatSnapshot({
      content: "",
      embeds: [{ title: "Title", description: "Desc", fields: [{ name: "k", value: "v" }], url: "https://x.y" }],
    });
    expect(out).toContain("[Embed: Title — Desc — k: v — https://x.y]");
  });

  it("lists attachments and exposes them for download", () => {
    const snaps = [{ content: "", attachments: [{ name: "a.png", url: "https://cdn/a.png", size: 10, contentType: "image/png" }] }];
    expect(formatForwardedBlock(snaps)).toContain("[Forwarded attachments: a.png]");
    expect(forwardedAttachments(snaps)).toHaveLength(1);
  });

  it("returns empty for empty snapshots", () => {
    expect(formatSnapshot({ content: "", embeds: [], attachments: [] })).toBe("");
    expect(formatForwardedBlock([])).toBe("");
  });

  it("truncates long content", () => {
    const out = formatSnapshot({ content: "x".repeat(5000) }, {}, 100);
    expect(out).toContain("[truncated 4900 chars]");
    expect(out.length).toBeLessThan(300);
  });

  it("title text prefers content then embed title", () => {
    expect(forwardedTitleText([{ content: "hi" }])).toBe("hi");
    expect(forwardedTitleText([{ content: "", embeds: [{ title: "T" }] }])).toBe("T");
  });

  it("adapts a discord.js-like message and never throws", () => {
    const att = new Map([["1", { name: "f.txt", url: "u", size: 1, contentType: "text/plain" }]]);
    const snaps = new Map([["9", { content: "c", createdTimestamp: 1, embeds: [], attachments: att }]]);
    const msg = { messageSnapshots: Object.assign(snaps, {}) };
    const out = snapshotsFromMessage(msg);
    expect(out[0].content).toBe("c");
    expect(out[0].attachments?.[0].name).toBe("f.txt");
    expect(snapshotsFromMessage({})).toEqual([]);
    expect(snapshotsFromMessage(null)).toEqual([]);
  });
});
