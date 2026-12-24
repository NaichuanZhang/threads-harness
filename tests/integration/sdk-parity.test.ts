// ---------------------------------------------------------------------------
// Session prompt and bridged tools
//
// The session builds its own system prompt and its own tool list, so pieces the
// rest of the bot relies on can quietly fall out of it. These tests pin the
// shared prompt fragments (exercised directly) and the wiring that consumes them
// (asserted against source, since building the real prompt would spawn an SDK
// child and touch the live DB).
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { MEMORY_RECALL_INSTRUCTIONS } from "../../src/shared/prompt-fragments.js";

const sessionSrc = readFileSync(
  new URL("../../src/sdk/session.ts", import.meta.url),
  "utf8",
);
const bridgeSrc = readFileSync(
  new URL("../../src/sdk/bridge.ts", import.meta.url),
  "utf8",
);

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

describe("shared prompt fragments", () => {
  it("names both memory tools so the session knows how to recall", () => {
    expect(MEMORY_RECALL_INSTRUCTIONS).toContain("memory_search");
    expect(MEMORY_RECALL_INSTRUCTIONS).toContain("memory_get");
  });

  it("is the single definition — the session imports rather than copies", () => {
    expect(sessionSrc).toContain('from "../shared/prompt-fragments.js"');
    expect(sessionSrc).not.toContain("const MEMORY_RECALL_INSTRUCTIONS = ");
  });
});

// ---------------------------------------------------------------------------
// Prompt wiring
// ---------------------------------------------------------------------------

describe("session system prompt", () => {
  it("injects soul and the shared memory instructions", () => {
    expect(sessionSrc).toContain("this.buildIdentityPrompt()");
    expect(sessionSrc).toContain("getSoul()");
    expect(sessionSrc).toContain("MEMORY_RECALL_INSTRUCTIONS");
  });

  it("records session failures in the error log, not only on the console", () => {
    expect(sessionSrc).toContain('log.error("SDK session error"');
  });
});

// ---------------------------------------------------------------------------
// Bridged context tools
// ---------------------------------------------------------------------------

describe("bridged context tools", () => {
  const CONTEXT_TOOLS = [
    "get_channel_history",
    "create_thread",
    "get_conversation_history",
    "get_conversation_stats",
  ];

  it("exposes the history and thread tools", () => {
    for (const name of CONTEXT_TOOLS) {
      expect(bridgeSrc).toContain(`tool(\n        "${name}"`);
    }
  });

  it("defaults channel-scoped tools to the session's own channel", () => {
    // Both take channel_id optionally; a session that omits it must hit its own
    // channel, not fail or guess.
    expect(bridgeSrc).toContain("args.channel_id ?? channelId");
    expect(bridgeSrc).toContain('runDiscordTool("get_channel_history"');
    expect(bridgeSrc).toContain('runDiscordTool("create_thread"');
  });

  it("reuses the shared conversation-history handler", () => {
    expect(bridgeSrc).toContain(
      'from "../shared/conversation-history.js"',
    );
    expect(bridgeSrc).toContain('runHistoryTool("get_conversation_history"');
    expect(bridgeSrc).toContain('runHistoryTool("get_conversation_stats"');
  });
});
