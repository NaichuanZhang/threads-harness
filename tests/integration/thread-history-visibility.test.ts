// /clear must also bind the tool that reads messages straight from Discord.
import { describe, it, expect } from "vitest";
import { getThreadClearCutoff, markThreadCleared } from "../../src/bot/thread-history.js";

describe("/clear cutoff", () => {
  it("is null for a thread that was never cleared", () => {
    expect(getThreadClearCutoff("never-cleared")).toBeNull();
  });

  it("is the time of the last /clear", () => {
    const before = Date.now();
    markThreadCleared("cleared");
    expect(getThreadClearCutoff("cleared")).toBeGreaterThanOrEqual(before);
  });
});
