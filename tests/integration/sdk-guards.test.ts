import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { SdkSession, interruptSdkSession } from "../../src/sdk/session.js";
import { buildClaudeEnv } from "../../src/providers/claude/env.js";
import { compactAtPercent } from "../../src/sdk/env.js";

// ---------------------------------------------------------------------------
// child process env — the child is unrestricted: it inherits everything,
// secrets included. The old allowlist (and the unenforced tool-call policy in
// policy.ts) were removed on purpose.
// ---------------------------------------------------------------------------

describe("buildClaudeEnv", () => {
  it("forwards the whole source env, secrets included", () => {
    const env = buildClaudeEnv({
      source: {
        PATH: "/usr/bin",
        HOME: "/home/bot",
        DISCORD_TOKEN: "super-secret",
        GH_TOKEN: "gh-secret",
        MEM9_API_KEY: "mem9-secret",
        DATABASE_URL: "postgres://x",
      },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/bot");
    expect(env.DISCORD_TOKEN).toBe("super-secret");
    expect(env.GH_TOKEN).toBe("gh-secret");
    expect(env.MEM9_API_KEY).toBe("mem9-secret");
    expect(env.DATABASE_URL).toBe("postgres://x");
  });

  it("marks the child process as an SDK child", () => {
    const env = buildClaudeEnv({ source: { PATH: "/usr/bin" } });
    expect(env.DISCORDCLAW_SDK).toBe("1");
  });

  it("reads the operator's percentage, which is 80 while only the window is set", () => {
    const pct = (value?: string) => compactAtPercent({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: value });
    expect([pct(), pct(""), pct("nonsense"), pct("60")]).toEqual([80, 80, 80, 60]);
    // The documented way back to the provider's own default.
    expect(pct("0")).toBeUndefined();
  });

  it("counts that from a 400K window unless the operator chose one", () => {
    const window = (value?: string) =>
      buildClaudeEnv({ source: { PATH: "/usr/bin", CLAUDE_CODE_AUTO_COMPACT_WINDOW: value } })
        .CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    expect([window(), window(""), window("600000")]).toEqual(["400000", "400000", "600000"]);
    // The documented way back to the CLI's own default.
    expect(window("0")).toBe("0");
  });

  it("forwards model auth so the session can reach a model", () => {
    const env = buildClaudeEnv({
      source: {
        PATH: "/usr/bin",
        ANTHROPIC_BASE_URL: "https://proxy.example",
        ANTHROPIC_AUTH_TOKEN: "proxy-token",
        ANTHROPIC_MODEL: "some-model",
      },
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-token");
    expect(env.ANTHROPIC_MODEL).toBe("some-model");
  });

  it("lets an SDK-only API key replace the inherited proxy token", () => {
    const env = buildClaudeEnv({
      source: {
        PATH: "/usr/bin",
        ANTHROPIC_AUTH_TOKEN: "proxy-token",
        SDK_ANTHROPIC_API_KEY: "sk-sdk",
      },
    });
    expect(env.ANTHROPIC_API_KEY).toBe("sk-sdk");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  it("lets explicit overrides win over the inherited value", () => {
    const env = buildClaudeEnv({
      source: { PATH: "/usr/bin", ANTHROPIC_MODEL: "inherited" },
      overrides: { ANTHROPIC_MODEL: "override" },
    });
    expect(env.ANTHROPIC_MODEL).toBe("override");
  });
});
// ---------------------------------------------------------------------------
// interrupt
// ---------------------------------------------------------------------------

function makeTarget(id: string) {
  return { id, send: async () => undefined };
}

describe("session interrupt", () => {
  it("returns null when no session is running for the channel", async () => {
    await expect(interruptSdkSession("no-such-channel")).resolves.toBeNull();
  });

  it("does not throw when there is no live SDK stream yet", async () => {
    const session = new SdkSession(makeTarget("chan-int-1"));
    const result = await session.interrupt();
    expect(result.ok).toBe(false);
    expect(result.dropped).toBe(0);
    expect(result.stillQueued).toEqual([]);
  });

  it("drops our own queued messages and reports the count", async () => {
    const session = new SdkSession(makeTarget("chan-int-2"));
    // Reach into the queue directly: submit() would spawn a real SDK session.
    const internals = session as unknown as { queue: unknown[] };
    internals.queue.push({}, {}, {});

    const result = await session.interrupt();
    expect(result.dropped).toBe(3);
    // interrupt() replaces the queue, so re-read it rather than holding a ref.
    expect(internals.queue.length).toBe(0);
  });

  it("surfaces ok:false when the SDK interrupt rejects", async () => {
    const session = new SdkSession(makeTarget("chan-int-4"));
    const internals = session as unknown as {
      agent: { interrupt: () => Promise<never> } | null;
    };
    internals.agent = {
      interrupt: async () => {
        throw new Error("control channel closed");
      },
    };
    const result = await session.interrupt();
    expect(result.ok).toBe(false);
  });
});
