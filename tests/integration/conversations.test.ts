// The conversations of one thread as they are kept on its settings row: which one is
// current, which ones wait, and which one goes on when the model changes.
import { describe, expect, it } from "vitest";
import { getProvider } from "../../src/providers/registry.js";
import {
  beginLate, behindSince, caughtUp, conversationFor, conversationsAside, currentAgent, currentConversation,
  dropConversations, dropCurrent, fits, giveTo, hasConversation, lose, nextAgent, putAside, settled, spentUsd, takeUp, withNextOf, withServer, withTurn,
  type Conversation, type Destination,
} from "../../src/sdk/conversations.js";
import { forkSettings } from "../../src/sdk/fork.js";

const claude = getProvider("claude");
const codex = getProvider("codex");
const CLAUDE = { sdkSessionId: "claude-1", provider: "claude", server: false, model: "claude-opus-5-5", contextTokens: 50_000 } as const;
const CODEX = { sdkSessionId: "codex-1", provider: "codex", server: false, model: "codex/some-model" } as const;
/** What is not part of a conversation. */
const THREAD = { effort: "high", threadModel: "claude-opus-5-5" };

describe("the current conversation", () => {
  it("is read from the row, and a field somebody broke by hand does not cost it", () => {
    expect(currentConversation({ ...THREAD, ...CLAUDE })).toEqual(CLAUDE);
    expect(currentConversation({ ...CLAUDE, contextTokens: "many", server: 7 })).toMatchObject({ sdkSessionId: "claude-1" });
    for (const none of [undefined, {}, { sdkSessionId: "" }, { sdkSessionId: 5 }]) expect(currentConversation(none)).toBeUndefined();
  });

  it("goes without the thread's own settings and without those put aside", () => {
    const two = putAside({ ...THREAD, ...CLAUDE }, 100);
    expect(dropCurrent({ ...two, ...CODEX })).toEqual(two);
    expect(dropConversations({ ...two, ...CODEX, spentUsd: 3 })).toEqual(THREAD);
  });

  it("stays with its agent when it is lost, so nobody else gets to read it", () => {
    const lost = beginLate({ ...THREAD, ...CODEX }, currentAgent(CODEX));
    expect(currentConversation(lost)).toBeUndefined();
    expect(currentAgent(lost)).toEqual({ provider: "codex", server: false });
    expect(lost).toMatchObject({ ...THREAD, partial: true, behindSince: 0 });
    expect(behindSince(lost)).toBe(0);
    expect(behindSince(caughtUp(lost))).toBeUndefined();
  });

  it("belongs to nobody in a thread that has none", () => {
    expect(currentAgent(THREAD)).toBeUndefined();
    expect(hasConversation(THREAD)).toBe(false);
    expect(nextAgent(THREAD)).toBeUndefined();
    expect(giveTo(THREAD, { provider: "codex", server: false })).toEqual(THREAD);
  });

  it("gets the server it runs on once, when that was not kept", () => {
    const { server: _unknown, ...old } = CLAUDE;
    expect(withServer(old, "gateway")).toEqual({ ...old, server: "gateway" });
    expect(withServer(CLAUDE, "gateway")).toBe(CLAUDE);
    expect(withServer(THREAD, "gateway")).toBe(THREAD);
  });

  it("is Claude's when that was not kept either", () => {
    const old = { sdkSessionId: "claude-1" };
    expect(currentAgent(old)).toEqual({ provider: "claude", server: undefined });
    expect(currentAgent(lose(old, "gateway"))).toEqual({ provider: "claude", server: "gateway" });
    expect(currentAgent(lose(CODEX, false))).toEqual({ provider: "codex", server: false });
  });

  it("can be followed by another agent, which then has the thread", () => {
    const having = { ...THREAD, ...CLAUDE };
    const next = { provider: "codex", server: false } as const;
    const given = giveTo(having, next);
    expect(nextAgent(having)).toEqual({ provider: "claude", server: false });
    expect([nextAgent(given), currentAgent(given)]).toEqual([next, { provider: "claude", server: false }]);
    expect(nextAgent(lose(given, false))).toEqual(next);

    expect(settled(given)).toEqual(having);
    expect(giveTo(given, { provider: "claude", server: false })).toEqual(having);
    expect(nextAgent(putAside(given, 1))).toBeUndefined();
    expect(withNextOf(having, given)).toEqual(given);
    expect(withNextOf(given, having)).toEqual(having);
    expect(nextAgent({ ...having, nextAgent: "nonsense" })).toEqual({ provider: "claude", server: false });
  });
});

describe("putting aside and taking up", () => {
  it("swaps two conversations and loses nothing of either", () => {
    const moved = { ...putAside({ ...THREAD, ...CLAUDE }, 100), ...CODEX };
    expect(conversationsAside(moved)).toEqual([{ ...CLAUDE, behindSince: 100 }]);
    const [waiting] = conversationsAside(moved);
    const back = takeUp(moved, waiting, 200);
    expect(back).toMatchObject({ ...THREAD, ...CLAUDE, behindSince: 100 });
    expect(conversationsAside(back)).toEqual([{ ...CODEX, behindSince: 200 }]);
  });

  it("remembers the first thing a conversation missed, not the last", () => {
    const neverTold = { ...CLAUDE, behindSince: 100 };
    expect(conversationsAside(putAside(neverTold, 900))[0].behindSince).toBe(100);
  });

  it("does not leave a field of one conversation on the other", () => {
    const forked = { ...CLAUDE, forkedFrom: { channelId: "111111111111111111" }, instructionsHash: "abc", partial: true };
    expect(takeUp(putAside(forked, 1), CODEX, 2)).not.toHaveProperty("forkedFrom");
    const back = takeUp({ ...putAside(CODEX, 1), ...forked }, { ...CODEX }, 2);
    expect(back).toMatchObject(CODEX);
    for (const field of ["forkedFrom", "instructionsHash", "partial"]) expect(back).not.toHaveProperty(field);
  });

  it("keeps the four used last", () => {
    let settings: Record<string, unknown> = {};
    for (let i = 1; i <= 6; i++) settings = putAside({ ...settings, ...CLAUDE, sdkSessionId: `c${i}` }, i);
    expect(conversationsAside(settings).map(({ sdkSessionId }) => sdkSessionId)).toEqual(["c6", "c5", "c4", "c3"]);
  });

  it("skips an entry that is no conversation", () => {
    expect(conversationsAside({ otherConversations: ["x", { provider: "codex" }, CODEX] })).toEqual([CODEX]);
    expect(conversationsAside({ otherConversations: "broken" })).toEqual([]);
  });

  it("does not change what it was given", () => {
    const settings = Object.freeze({ ...THREAD, ...CLAUDE });
    putAside(settings, 1);
    takeUp(settings, CODEX, 1);
    withTurn(settings, { totalUsd: 1, billedUsd: 1 });
  });
});

describe("what the thread cost", () => {
  it("adds up over its conversations", () => {
    const first = withTurn({ ...THREAD, ...CLAUDE }, { totalUsd: 0.5, billedUsd: 0.5, contextTokens: 10 });
    expect(first).toMatchObject({ sdkCostUsd: 0.5, contextTokens: 10 });
    const second = withTurn({ ...putAside(first, 1), ...CODEX }, { totalUsd: 0.25, billedUsd: 0.25 });
    expect(spentUsd(second)).toBe(0.75);
    // It resumes at its own total, and only the new turn is added.
    const back = withTurn(takeUp(second, conversationsAside(second)[0], 2), { totalUsd: 0.6, billedUsd: 0.1 });
    expect(spentUsd(back)).toBeCloseTo(0.85);
    expect(back.sdkCostUsd).toBe(0.6);
  });

  it("starts from what a conversation cost before the sum was kept", () => {
    expect(spentUsd({ ...CLAUDE, sdkCostUsd: 2 })).toBe(2);
    expect(spentUsd(putAside({ ...CLAUDE, sdkCostUsd: 2 }, 1))).toBe(2);
    expect(spentUsd(withTurn({ ...CLAUDE, sdkCostUsd: 2 }, { totalUsd: 2.5, billedUsd: 0.5 }))).toBe(2.5);
  });

  it("leaves out a model server and a plan, whose figures are nobody's bill", () => {
    const local = withTurn({ ...CLAUDE, server: "gateway" }, { totalUsd: 4 });
    expect(local.sdkCostUsd).toBe(4);
    expect(spentUsd(local)).toBe(0);
    expect(spentUsd(putAside(local, 1))).toBe(0);
  });
});

describe("which conversation goes on", () => {
  const to = (change: Partial<Destination> = {}): Destination => ({ provider: claude, model: "claude-sonnet-5-5", window: 200_000, takesUpTo: 144_000, ...change });

  it("the current one, with another model that has room for it", () => {
    expect(conversationFor(CLAUDE, to())?.sdkSessionId).toBe("claude-1");
    expect(conversationFor({ ...CLAUDE, contextTokens: 170_000 }, to())).toBeUndefined();
    expect(conversationFor({ ...CLAUDE, contextTokens: 170_000 }, to({ window: 1_000_000, takesUpTo: 784_000 }))).toBeDefined();
  });

  it("not where it would be summarised at once, although it still fits in the window", () => {
    expect(fits({ ...CLAUDE, contextTokens: 144_000 }, to())).toBe(true);
    expect(fits({ ...CLAUDE, contextTokens: 150_000 }, to())).toBe(false);
    // The agent decides that itself and does not say when.
    expect(fits({ ...CLAUDE, contextTokens: 150_000 }, to({ takesUpTo: undefined }))).toBe(true);
    expect(fits({ ...CLAUDE, contextTokens: 170_000 }, to({ takesUpTo: undefined }))).toBe(false);
  });

  it("however full it is with the model it had, or when nobody knows how much the new one takes", () => {
    const full = { ...CLAUDE, contextTokens: 199_000 };
    expect(conversationFor(full, to({ model: CLAUDE.model }))).toBeDefined();
    expect(conversationFor(full, to({ window: undefined, takesUpTo: undefined }))).toBeDefined();
  });

  it("is taken for a long one when it was never measured", () => {
    const { contextTokens: _unknown, ...unmeasured } = CLAUDE;
    expect(fits(unmeasured, to())).toBe(true);
    expect(fits(unmeasured, to({ window: 100_000, takesUpTo: 64_000 }))).toBe(false);
  });

  it("not on another server, in neither direction", () => {
    expect(fits(CLAUDE, to({ server: "gateway" }))).toBe(false);
    expect(fits({ ...CLAUDE, server: "gateway" }, to())).toBe(false);
    expect(fits({ ...CLAUDE, server: "gateway" }, to({ server: "other" }))).toBe(false);
    expect(fits({ ...CLAUDE, server: "gateway" }, to({ server: "gateway", window: 1_000 }))).toBe(true);
  });

  it("anywhere while it is unknown where it ran, as before that was kept", () => {
    const { server: _unknown, ...old } = CLAUDE;
    expect(fits(old, to({ server: "gateway" }))).toBe(true);
  });

  it("the one that was put aside, when the thread returns to its agent", () => {
    const moved = { ...putAside(CLAUDE, 1), ...CODEX };
    expect(conversationFor(moved, to())?.sdkSessionId).toBe("claude-1");
    expect(conversationFor(moved, to({ provider: codex, model: CODEX.model }))?.sdkSessionId).toBe("codex-1");
    expect(conversationFor(putAside(CODEX, 1), to())).toBeUndefined();
  });

  it("the one that was there from the beginning before one with only a summary", () => {
    const summary = { ...CLAUDE, sdkSessionId: "claude-2", partial: true, contextTokens: 5_000 } satisfies Conversation;
    const both = { ...putAside({ ...CLAUDE, contextTokens: 170_000 }, 1), ...summary };
    expect(conversationFor(both, to({ window: 1_000_000, takesUpTo: 784_000 }))?.sdkSessionId).toBe("claude-1");
    expect(conversationFor(both, to())?.sdkSessionId).toBe("claude-2");
    // It was left for being too long. Without a model list nobody knows whether it still is.
    expect(conversationFor(both, to({ window: undefined, takesUpTo: undefined }))?.sdkSessionId).toBe("claude-2");
    expect(conversationFor(both, to({ window: undefined, takesUpTo: undefined, model: CLAUDE.model }))?.sdkSessionId).toBe("claude-2");
    const other = { ...both, model: "claude-haiku-5-5" };
    expect(conversationFor(other, to({ window: undefined, takesUpTo: undefined, model: CLAUDE.model }))?.sdkSessionId).toBe("claude-1");
  });
});

it("a fork gets the current conversation only, and counts its cost from zero", () => {
  const source = { ...putAside({ ...THREAD, ...CLAUDE, sdkCostUsd: 2 }, 1), ...CODEX };
  const origin = { channelId: "111111111111111111", parentId: null, midTurn: false };
  const fork = forkSettings(source, "codex-2", origin);
  expect(fork).toEqual({ ...THREAD, ...CODEX, sdkSessionId: "codex-2", forkedFrom: origin });
  expect(spentUsd(fork)).toBe(0);
});
